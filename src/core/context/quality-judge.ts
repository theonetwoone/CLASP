// Optional semantic quality review for standards, lived lessons, and capsule
// orientation. Capsule reconstruction acceptance lives elsewhere.

import {
  asBool,
  BrainJudgmentMode,
  parseJsonObject,
  shouldBrainJudge,
} from "../agent/brain-judgment";
import { assessLessonSpecificity, LessonReport } from "./lesson";
import {
  assessStandardQuality,
  missingStandardSections,
  standardStyleLeaks,
  StandardQualityResult,
  styleLeakReason,
} from "./standard-quality";
import { ChatMessage, Provider } from "../providers/types";
import { chatJsonTask } from "../providers/structured";

export interface QualityIssue {
  code: string;
  message: string;
  severity: "error" | "warn";
}

export interface QualityJudgeResult {
  ok: boolean;
  issues: QualityIssue[];
  rationale: string;
  usedModel: boolean;
  /** For standard_save error string compatibility. */
  reason?: string;
  /**
   * Whether the judge's reply was actually constrained by the provider, or why
   * not (`structured.ts`). Absent on the heuristic fallback paths, which never
   * made a model call — there is nothing to report about a call that did not
   * happen.
   */
  structuredOutput?: string;
  /** Deterministic style-leak findings that overrode/warned on this verdict. */
  leakHits?: number;
}

const QUALITY_SYSTEM = [
  "You are CLASP's domain-neutral quality judge for standards, lived lessons, and capsule orientation.",
  "Return ONLY a JSON object (no markdown fence) with:",
  "  ok: bool",
  "  issues: [{code, message, severity}] — severity error|warn",
  "  rationale: string — ≤2 sentences",
  "",
  "Codes to use when rejecting a STANDARD:",
  "  style_lock — STANDARD encodes the corpus's style, stack, tokens, fonts, libraries/brands, file paths or component/API identifiers, or tells a future project to resemble the baseline",
  "  legacy_shape — STANDARD uses the old domain/style-family/systems/levels structure instead of the outcome-based sections",
  "  missing_sections — STANDARD lacks a required section: Outcome bar; Craft principles; Verification & honesty; Anti-patterns; Range & non-repetition",
  "  complexity_mandate — STANDARD treats more complexity/effects/density/levels as the goal or a ranking",
  "  inventory — STANDARD is a file/app inventory",
  "  feature_checklist — STANDARD is a product feature shopping list",
  "  recipe_locks — STANDARD incorrectly locks domain-specific implementation recipes or CSS/API contracts as universal quality rules",
  "  thin_bar — STANDARD is slogan-only or lacks measurable outcome/craft criteria a fresh instance can apply and verify",
  "  no_verification — STANDARD never says how the claimed quality is checked, tested, or reported",
  "  no_range — STANDARD presents the corpus as a template/required feature set or omits range/non-repetition guidance",
  "  convergence_mandate — STANDARD prescribes mandatory implementation, style, architecture, feature inventory or fixed workflow/process; demands uniformity or consistency across different briefs; makes checklist/rubric compliance or generic professional polish the goal; or treats recurring patterns/frequency as requirements (it transfers compliance rather than judgment)",
  "Codes to use when rejecting a lesson:",
  "  lesson_broad_ban — blanket technique ban without situation",
  "  lesson_vague — vague 'be better' without failure mode",
  "Codes to use when rejecting a capsule:",
  "  grasp_paraphrase — essence repeats source wording without preserving its governing meaning or useful distinctions",
  "  grasp_not_reconstructable — essence cannot orient the promised knowledge, skill, fact, theory, story, or decision",
  "",
  "A good STANDARD is a PORTABLE QUALITY standard. The baseline corpus is EVIDENCE of outcomes and craft — not a style, stack, component inventory, domain, or complexity level to reproduce.",
  "It must: state observable outcomes and fit-to-brief; state transferable craft criteria and how to verify them (tests/checks/behaviour/review); say how errors, limits and unverified claims are handled honestly; name concrete anti-patterns (template smell, style cosplay, effect-without-purpose, copying a reference/baseline look, over-engineering, secrets, junk artifacts); and make clear that the bar is judged on outcomes — different briefs may legitimately choose different visual languages, stacks and structures, so the corpus is never a template or a required feature set, and more effects/libraries/complexity is not better.",
  `Required sections: ${["Outcome bar", "Craft principles", "Verification & honesty", "Anti-patterns", "Range & non-repetition"].map((s) => "### " + s).join(", ")}. Missing any is an error (missing_sections). Legacy sections (Domains & scale, Style families, Systems & methods, Cross-cutting craft, Imagery & composition, Documents & research quality) are legacy_shape style-lock.`,
  "Reject style-locked text even when it is well written; reject 'the baseline does X, so do X'; reject a bar whose bullets could only be met by copying the corpus's look, stack or features.",
  "For Kind: standard, also reject convergence-inducing bars (convergence_mandate): quality criteria are desirable outcomes and judgment, not a mandatory implementation/design/architecture/feature/process checklist; a bar that would push different briefs toward one house style, structure, workflow or rubric-compliance is a failure even if it contains no concrete tokens or brands. Product intelligence, creative direction/perceived quality, coherence, resource/ownership trade-offs, cross-medium applicability and a quality-preservation/non-convergence guard are expected substance; do not reject for their absence alone if the bar is otherwise sound, but flag `thin_bar` if it is only engineering compliance.",
  "For capsule_taste: judge Grasp according to the capsule kind. A fact, concept, theory, narrative, decision model, and embodied skill need different forms; do not force all of them into imperative verbs or a procedure template.",
  "Concrete domain terms are valid when source-grounded. Prefer a named band/edge repair over shortening or rewriting the whole capsule.",
  "This capsule-only taste pass lacks the source contract, so treat possible semantic thinness as a warning; the fresh receiver and separate source judge own acceptance.",
  "Reject slogan-only bars ('be polished'). Do not invent requirements.",
  "For Kind: standard, a deterministic scan of the FULL text is included in the user message (which required sections exist, count of literal style leaks, shape gate). Trust that scan for section presence and literal leaks; judge the substance. Do NOT report missing_sections when the scan says all five sections are present.",
].join("\n");

// Evaluate every section of the standard. A prefix-only review can falsely report missing
// sections.
const JUDGE_FULL_BODY_CAP = 120_000;

function judgeBodyText(body: string): string {
  const text = String(body ?? "");
  if (text.length <= JUDGE_FULL_BODY_CAP) return text;
  const head = 90_000;
  const tail = 28_000;
  const omitted = text.length - head - tail;
  return (
    text.slice(0, head) +
    `\n\n[… middle omitted for the judge prompt (${omitted} chars); deterministic checks ran on the FULL text …]\n\n` +
    text.slice(-tail)
  );
}

/**
 * The verdict contract above, as a JSON Schema. Every field is one the parser
 * below already reads, and `required` matches the prompt's own "Return ONLY a
 * JSON object with: ok / issues / rationale" — so a constraining provider is
 * asked for exactly the reply this judge was always documented to accept, and a
 * provider that cannot constrain never sees the field at all.
 */
export const QUALITY_JUDGE_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    ok: { type: "boolean" },
    issues: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          code: { type: "string" },
          message: { type: "string" },
          severity: { type: "string", enum: ["error", "warn"] },
        },
        required: ["code", "message", "severity"],
      },
    },
    rationale: { type: "string" },
  },
  required: ["ok", "issues", "rationale"],
};

/**
 * Deterministic style-leak gate — the reason the judge cannot silently pass a
 * style-locked draft. Runs on the heuristic path too, so `standard_save` (which
 * may have no provider) still refuses corpus leakage; structural warnings stay
 * warn-only here so a user-owned standard of unusual shape is not rejected
 * mechanically (contract-check.ts pins that heuristic). The distill path runs
 * assessStandardQuality itself as a hard shape gate.
 */
function heuristicStandard(content: string): QualityJudgeResult {
  const r: StandardQualityResult = assessStandardQuality(content);
  const tooShort = String(content || "").trim().length < 40;
  if (tooShort) {
    return {
      ok: false,
      issues: [
        {
          code: "too_short",
          message: r.reason || "standard too short — need a portable QUALITY bar",
          severity: "error",
        },
      ],
      rationale: r.reason || "standard too short",
      usedModel: false,
    };
  }
  const leaks = r.leaks || [];
  if (leaks.length > 0) {
    const message = styleLeakReason(leaks);
    return {
      ok: false,
      issues: [{ code: "style_lock", message, severity: "error" }],
      rationale: message,
      usedModel: false,
      leakHits: leaks.length,
    };
  }
  const issues: QualityIssue[] =
    !r.ok && r.reason
      ? [
          {
            code: r.code || "quality",
            message: r.reason,
            severity: "warn",
          },
        ]
      : [];
  return {
    ok: true,
    issues,
    rationale: r.reason || "heuristic quality warning pass",
    usedModel: false,
    leakHits: 0,
  };
}

/** Force the deterministic style-leak verdict over whatever the model said. */
function withStyleLeakGate(result: QualityJudgeResult, content: string): QualityJudgeResult {
  const leaks = standardStyleLeaks(content);
  if (!leaks.length) return result;
  const message = styleLeakReason(leaks);
  const others = result.issues.filter((issue) => issue.code !== "style_lock");
  const reason =
    result.reason && !/style-lock leaks/i.test(result.reason)
      ? `${message} (judge: ${result.reason})`
      : message;
  return {
    ...result,
    ok: false,
    issues: [
      { code: "style_lock", message, severity: "error" as const },
      ...others.filter((issue) => issue.message !== message),
    ],
    reason,
    rationale: /style-lock leaks/i.test(result.rationale) ? result.rationale : reason,
    leakHits: leaks.length,
  };
}

function heuristicLesson(lesson: string, because?: string): QualityJudgeResult {
  const r: LessonReport = assessLessonSpecificity(lesson, because);
  const errors = r.issues.filter((i) => i.severity === "error");
  return {
    ok: r.ok,
    issues: r.issues.map((i) => ({
      code: i.code,
      message: i.message,
      severity: i.severity,
    })),
    rationale: r.ok ? "heuristic lesson warning pass" : errors[0]?.message || "lesson refused",
    usedModel: false,
  };
}

async function runJudge(opts: {
  provider: Provider;
  mode: BrainJudgmentMode;
  kind: "standard" | "lesson" | "capsule_taste";
  body: string;
  signal?: AbortSignal;
  fallback: QualityJudgeResult;
}): Promise<QualityJudgeResult> {
  if (!shouldBrainJudge(opts.mode)) return opts.fallback;
  try {
    let precheck = "";
    if (opts.kind === "standard") {
      const shape = assessStandardQuality(opts.body);
      const missing = missingStandardSections(opts.body);
      precheck =
        `Deterministic scan of the FULL text (authoritative for section presence and literal leaks): ` +
        `required sections ${missing.length ? "MISSING: " + missing.join(", ") : "all present"}; ` +
        `style-leak findings: ${(shape.leaks || []).length}; ` +
        `shape gate: ${shape.ok ? "pass" : "fail" + (shape.reason ? " — " + shape.reason.slice(0, 200) : "")}.\n` +
        (missing.length === 0
          ? "All five required sections are present in the full text; do NOT report missing_sections or legacy_shape. Judge the substance (thin bar, style lock in spirit, no verification, no range, complexity mandate, inventory, feature checklist, recipe locks).\n\n"
          : "\n");
    }
    const messages: ChatMessage[] = [
      { role: "system", content: QUALITY_SYSTEM },
      {
        role: "user",
        content: `Kind: ${opts.kind}\n${precheck}Text:\n${judgeBodyText(opts.body)}`,
      },
    ];
    const result = await chatJsonTask({
      provider: opts.provider,
      task: { name: "quality_judge", schema: QUALITY_JUDGE_JSON_SCHEMA },
      messages,
      chat: {
        signal: opts.signal,
        maxTokens: 600,
      },
    });
    const parsed = parseJsonObject(String(result.result?.text ?? ""));
    if (!parsed) return { ...opts.fallback, structuredOutput: result.description };
    const issuesRaw = Array.isArray(parsed.issues) ? parsed.issues : [];
    const issues: QualityIssue[] = issuesRaw
      .map((raw) => {
        const o = raw as Record<string, unknown>;
        const severity =
          o.severity === "warn" ? ("warn" as const) : ("error" as const);
        return {
          code: String(o.code || "quality"),
          message: String(o.message || ""),
          severity,
        };
      })
      .filter((i) => i.message);
    const ok = asBool(parsed.ok);
    const rationale = String(parsed.rationale || "").trim() || "quality judged";
    const errors = issues.filter((i) => i.severity === "error");
    return {
      ok: ok && errors.length === 0,
      issues,
      rationale,
      usedModel: true,
      reason: errors[0]?.message,
      structuredOutput: result.description,
    };
  } catch {
    return opts.fallback;
  }
}

export async function judgeStandardQuality(opts: {
  provider?: Provider | null;
  mode: BrainJudgmentMode;
  content: string;
  signal?: AbortSignal;
}): Promise<QualityJudgeResult> {
  const fallback = heuristicStandard(opts.content);
  const result = !opts.provider
    ? fallback
    : await runJudge({
        provider: opts.provider,
        mode: opts.mode,
        kind: "standard",
        body: opts.content,
        signal: opts.signal,
        fallback,
      });
  // Deterministic safety net: a model (or a lexically lenient heuristic) saying
  // "ok" can never turn a style-locked draft into a passed standard.
  let gated = withStyleLeakGate(result, opts.content);
  /**
   * RECONCILE STRUCTURE ERRORS AGAINST THE DETERMINISTIC SCAN.
   *
   * Missing required sections and legacy headings are facts a deterministic scan computes on the
   * full text. If that scan says all five sections are present, a model error claiming
   * `missing_sections` (or `legacy_shape`) is a contradiction — e.g. the 8,000-char judge
   * truncation on 2026-12-14 made the judge report three sections absent from a complete bar.
   * Drop only those contradicted structure errors; semantic objections (style_lock, thin_bar,
   * no_verification, no_range, complexity_mandate, inventory, feature_checklist, recipe_locks)
   * still stand.
   */
  const missing = missingStandardSections(opts.content);
  if (missing.length === 0) {
    const contradicted = new Set(["missing_sections", "legacy_shape"]);
    const dropped = gated.issues.filter((issue) => issue.severity === "error" && contradicted.has(issue.code));
    if (dropped.length) {
      const kept = gated.issues.filter((issue) => !dropped.includes(issue));
      const remainingErrors = kept.filter((issue) => issue.severity === "error");
      gated = {
        ...gated,
        issues: kept,
        ok: remainingErrors.length === 0,
        reason: remainingErrors[0]?.message,
        rationale:
          gated.rationale && !remainingErrors.length
            ? `${gated.rationale} (deterministic scan confirms all five required sections are present; contradicted structure error dropped)`
            : gated.rationale,
      };
    }
  }
  return gated;
}

export async function judgeLessonSpecificity(opts: {
  provider?: Provider | null;
  mode: BrainJudgmentMode;
  lesson: string;
  because?: string;
  signal?: AbortSignal;
}): Promise<QualityJudgeResult> {
  const fallback = heuristicLesson(opts.lesson, opts.because);
  if (!opts.provider) return fallback;
  const body = opts.because
    ? `Lesson: ${opts.lesson}\nBecause: ${opts.because}`
    : `Lesson: ${opts.lesson}`;
  return runJudge({
    provider: opts.provider,
    mode: opts.mode,
    kind: "lesson",
    body,
    signal: opts.signal,
    fallback,
  });
}

/** Advisory capsule-only orientation overlay. Source-relative acceptance is separate. */
export async function judgeCapsuleTaste(opts: {
  provider?: Provider | null;
  mode: BrainJudgmentMode;
  essence: string;
  cue?: string;
  title?: string;
  kind?: string;
  signal?: AbortSignal;
}): Promise<QualityJudgeResult> {
  const fallback: QualityJudgeResult = {
    ok: true,
    issues: [],
    rationale: "no capsule taste overlay",
    usedModel: false,
  };
  // Heuristic taste is already inside assessCapsuleQuality — when off, callers skip this.
  if (!opts.provider || !shouldBrainJudge(opts.mode)) return fallback;
  return runJudge({
    provider: opts.provider,
    mode: opts.mode,
    kind: "capsule_taste",
    body:
      `kind=${opts.kind || "memory"}\n` +
      (opts.title ? `title: ${opts.title}\n` : "") +
      (opts.cue ? `cue:\n${opts.cue}\n` : "") +
      `essence (Grasp):\n${opts.essence}\n` +
      `Judge whether Grasp preserves a useful governing meaning appropriate to this capsule kind. Do not require an action procedure for non-procedural knowledge.`,
    signal: opts.signal,
    fallback,
  });
}

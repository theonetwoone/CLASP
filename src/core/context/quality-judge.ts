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
  StandardQualityResult,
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
}

const QUALITY_SYSTEM = [
  "You are CLASP's domain-neutral quality judge for standards, lived lessons, and capsule orientation.",
  "Return ONLY a JSON object (no markdown fence) with:",
  "  ok: bool",
  "  issues: [{code, message, severity}] — severity error|warn",
  "  rationale: string — ≤2 sentences",
  "",
  "Codes to use when rejecting:",
  "  lesson_broad_ban — blanket technique ban without situation",
  "  lesson_vague — vague 'be better' without failure mode",
  "  inventory — STANDARD is a file/app inventory",
  "  feature_checklist — STANDARD is a product feature shopping list",
  "  recipe_locks — STANDARD incorrectly locks domain-specific implementation recipes as universal quality rules",
  "  thin_bar — STANDARD lacks portable quality/complexity levels for a fresh instance",
  "  grasp_paraphrase — essence repeats source wording without preserving its governing meaning or useful distinctions",
  "  grasp_not_reconstructable — essence cannot orient the promised knowledge, skill, fact, theory, story, or decision",
  "",
  "For capsule_taste: judge Grasp according to the capsule kind. A fact, concept, theory, narrative, decision model, and embodied skill need different forms; do not force all of them into imperative verbs or a procedure template.",
  "Concrete domain terms are valid when source-grounded. Prefer a named band/edge repair over shortening or rewriting the whole capsule.",
  "This capsule-only taste pass lacks the source contract, so treat possible semantic thinness as a warning; the fresh receiver and separate source judge own acceptance.",
  "Reject slogan-only bars ('be polished'). Do not invent requirements.",
].join("\n");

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

function heuristicStandard(content: string): QualityJudgeResult {
  const r: StandardQualityResult = assessStandardQuality(content);
  const tooShort = String(content || "").trim().length < 40;
  return {
    ok: tooShort ? false : true,
    issues: r.ok
      ? []
      : [
          {
            code: tooShort ? "too_short" : "inventory",
            message: r.reason || "standard failed quality check",
            severity: tooShort ? "error" : "warn",
          },
        ],
    rationale: r.reason || "semantic standard judge unavailable; heuristic warning only",
    usedModel: false,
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
    const messages: ChatMessage[] = [
      { role: "system", content: QUALITY_SYSTEM },
      {
        role: "user",
        content: `Kind: ${opts.kind}\n\nText:\n${opts.body.slice(0, 8000)}`,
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
  if (!opts.provider) return fallback;
  return runJudge({
    provider: opts.provider,
    mode: opts.mode,
    kind: "standard",
    body: opts.content,
    signal: opts.signal,
    fallback,
  });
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

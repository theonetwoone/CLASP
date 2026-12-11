// Lived-lesson specificity — deterministic gate for standard_amend and
// failure capsules. Rejects broad technique bans and vague "don't be generic"
// lines; accepts situated situation + failure + instead rules.

export interface LessonIssue {
  code: string;
  message: string;
  severity: "error" | "warn";
}

export interface LessonReport {
  ok: boolean;
  issues: LessonIssue[];
}

/** Materials/techniques that must not be blanket-banned without situation. */
const TECHNIQUE_TOKENS =
  /\b(purple|violet|indigo|pink|cyan|neon|glassmorphism|glass(?:\s|-)?morphism|inter|roboto|arial|tailwind|webgl|three\.?js|lucide|gsap|dark\s*mode|gradient|particle(?:s)?)\b/i;

const BAN_PREFIX =
  /\b(never\s+use|do\s+not\s+use|don't\s+use|no\s+more|avoid\s+using|ban|forbidden|not\s+allowed\s+to\s+use)\b/i;

const VAGUE_ONLY =
  /^(?:-\s*)?(?:don'?t\s+be\s+generic|be\s+more\s+creative|make\s+it\s+(?:better|cooler|nicer|prettier)|avoid\s+generic(?:\s+ai)?(?:\s+slop)?|no\s+generic\s+(?:results?|sites?|pages?)|be\s+original)\.?$/i;

/** Hints that the lesson is situated (when it fires / what failed / instead). */
const SITUATION_CUES =
  /\b(when|for|if|after|asked|ask|showcase|brief|user|this\s+run|delivered|shipped|instead|prefer|refuse\s+stock|saas\s+hero|cdn\s+tailwind|elite\s+showcase|open-?ended)\b/i;

const INSTEAD_CUES =
  /\b(instead|prefer|choose|pick|direct(?:ed)?|justify|one\s+coherent|visual\s+grammar|against\s+the\s+brief)\b/i;

/**
 * Assess whether a lived lesson is specific enough to keep.
 * Combined text (lesson + because) is checked for bans/vagueness.
 */
export function assessLessonSpecificity(lesson: string, because?: string): LessonReport {
  const issues: LessonIssue[] = [];
  const body = String(lesson ?? "").trim();
  const why = String(because ?? "").trim();
  const combined = why ? `${body}\n${why}` : body;

  if (body.length < 48) {
    issues.push({
      code: "lesson_too_short",
      message:
        "lesson too short — name situation + concrete failure mode + what to do instead",
      severity: "error",
    });
  }
  if (body.length > 600) {
    issues.push({
      code: "lesson_too_long",
      message: "lesson too long — one specific bullet, not an essay",
      severity: "error",
    });
  }

  if (VAGUE_ONLY.test(body) || VAGUE_ONLY.test(combined.trim())) {
    issues.push({
      code: "lesson_vague",
      message:
        "too vague — \"don't be generic\" is not a rule; name what failed in the artifact vs the ask",
      severity: "error",
    });
  }

  // Bare technique ban: ban-prefix + technique token. Must include situation AND
  // an instead/prefer path — a thin "user hated it" because is not enough.
  const looksLikeBan = BAN_PREFIX.test(combined) && TECHNIQUE_TOKENS.test(combined);
  const hasSituation = SITUATION_CUES.test(combined);
  const hasInstead = INSTEAD_CUES.test(combined);
  if (looksLikeBan && !(hasSituation && hasInstead)) {
    issues.push({
      code: "lesson_broad_ban",
      message:
        "broad technique/material ban refused — do not ban purple/glass/Inter/etc. forever; " +
        "write a situated rule (when this ask, what failed, what to prefer instead)",
      severity: "error",
    });
  }

  // Even without ban-prefix, a one-liner that is only "no purple" / "no glassmorphism".
  if (
    /^\s*-?\s*(no|never|avoid)\s+.{0,40}$/i.test(body) &&
    TECHNIQUE_TOKENS.test(body) &&
    !(hasSituation && hasInstead)
  ) {
    issues.push({
      code: "lesson_broad_ban",
      message:
        "broad technique ban refused — situate the failure against the user's ask instead",
      severity: "error",
    });
  }

  if (!why) {
    issues.push({
      code: "lesson_no_because",
      message:
        "because is required — one line: what the user said + what was wrong in the delivered work",
      severity: "error",
    });
  } else if (why.length < 20) {
    issues.push({
      code: "lesson_because_thin",
      message: "because too thin — cite the critique and the concrete artifact failure",
      severity: "error",
    });
  }

  // Soft warn when situation cues are weak but not a hard ban.
  if (
    body.length >= 48 &&
    !SITUATION_CUES.test(combined) &&
    !issues.some((i) => i.severity === "error")
  ) {
    issues.push({
      code: "lesson_weak_situation",
      message: "lesson should say when it fires (task shape / ask) so it is not a forever ban",
      severity: "warn",
    });
  }

  const ok = !issues.some((i) => i.severity === "error");
  return { ok, issues };
}

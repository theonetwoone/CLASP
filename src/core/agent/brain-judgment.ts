// Shared brain-judgment mode — craft taste, quality gates, field re-rank.
// When a model pass succeeds (usedModel), it owns the verdict; heuristics
// are fallback-only (off / parse fail / provider error).

export type BrainJudgmentMode = "auto" | "on" | "off";

export function normalizeBrainJudgment(raw: unknown): BrainJudgmentMode {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (s === "on" || s === "off" || s === "auto") return s;
  return "auto";
}

/** True when a cheap model judge should be attempted. */
export function shouldBrainJudge(mode: BrainJudgmentMode): boolean {
  return mode === "on" || mode === "auto";
}

/**
 * Extract the first COMPLETE JSON object from a model response.
 *
 * Why this is a scanner and not `slice(indexOf("{"), lastIndexOf("}"))`: the
 * response is prose plus JSON, and a reflector looking at HTML/CSS/JS naturally
 * writes braces in that prose. Measured (the owner's live runs,
 * run_mu5xb7uc_ir2ytj and the two runs beside it — every one of them lost its
 * progress reflection three times and then ran to completion with no reflection
 * at all): a response like
 *
 *   {"criterionId":"C1","decision":"verify",...}
 *   I checked the block {public/} and the rest.
 *
 * slices to the trailing `}` in the prose and fails to parse. Scanning forward
 * from the first `{` and returning the first balanced object ignores both prose
 * and braces inside string literals, which is what the model actually emits.
 */
export function extractJsonObject(text: string): string | null {
  const body = String(text || "");
  const open = body.indexOf("{");
  if (open < 0) return null;
  // A "{" that comes AFTER the final "}" belongs to a brace in the surrounding
  // prose (for example "…}\nI checked the block {public/}"), not to a JSON object.
  // Without this the scanner finds the prose brace and stops early on a nonsense
  // one-key object. Only an opening brace BEFORE the final closing brace can start
  // the object we are after.
  if (body.lastIndexOf("{") > body.lastIndexOf("}")) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = open; index < body.length; index += 1) {
    const char = body[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return body.slice(open, index + 1);
    }
  }
  // Unbalanced: the response was cut off (a stream that ended, a completion cap).
  // No object can be recovered from a partial one, so say so instead of guessing.
  return null;
}

export function parseJsonObject(text: string): Record<string, unknown> | null {
  const raw = String(text || "").trim();
  if (!raw) return null;
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1].trim() : raw;
  // 1. The first complete balanced object — the ordinary case, and the only one
  //    that survives braces in the surrounding prose.
  const scanned = extractJsonObject(body);
  if (scanned) {
    try {
      const parsed = JSON.parse(scanned) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* fall through to the wider slice */
    }
  }
  // 2. Fallback: the widest brace span. This is what the old implementation
  //    always did; it stays as a second chance for responses where the balanced
  //    scan stops early (for example an unquoted brace inside a value).
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(body.slice(start, end + 1)) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function asBool(v: unknown): boolean {
  return v === true || v === "true" || v === 1 || v === "1";
}

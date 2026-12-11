import type { CapsuleSourceMap } from "./reconstruction";

/** Mechanical citation integrity only. Semantic grounding is still decided by
 * the independent source auditor. Never fuzzy-match a quotation or alter it. */
export function checkSourceNoteAnchors(observations: unknown[], sourceMap: CapsuleSourceMap) {
  const issues: Array<{ index: number; reason: string; observation: unknown }> = [];
  const corrections: Array<{ index: number; from: string[]; to: string[]; reason: string }> = [];
  const ids = new Set(sourceMap.evidence.map(entry => entry.id));
  const checked = observations.map((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) { issues.push({ index, reason: "Observation must be an object", observation: raw }); return raw; }
    const value = { ...raw } as Record<string, unknown>;
    const supplied = Array.isArray(value.sourceRefs) ? value.sourceRefs.map(String) : [];
    let refs = [...new Set(supplied.filter(id => ids.has(id)))];
    const snippet = typeof value.exactSnippet === "string" ? value.exactSnippet.trim() : "";
    if (snippet && !sourceMap.evidence.some(entry => refs.includes(entry.id) && entry.excerpt.includes(snippet))) {
      const matches = sourceMap.evidence.filter(entry => entry.excerpt.includes(snippet));
      if (matches.length === 1) {
        refs = [...new Set([...refs, matches[0].id])];
        corrections.push({ index, from: supplied, to: refs, reason: "Unique literal quotation located in retained evidence; semantic claim still requires audit." });
      } else {
        issues.push({ index, reason: matches.length ? "Quotation has ambiguous source ownership; select its exact cited evidence ID" : "exactSnippet is not verbatim in retained evidence; supply an exact short quotation or omit exactSnippet and retain an honestly paraphrased statement with citations", observation: value });
      }
    }
    value.sourceRefs = refs;
    if (!refs.length) issues.push({ index, reason: `No valid sourceRefs. Supplied: ${supplied.join(", ") || "none"}`, observation: value });
    return value;
  });
  const bad = new Set(issues.map(issue => issue.index));
  return { observations: checked, issues, corrections, valid: checked.filter((_, index) => !bad.has(index)) };
}

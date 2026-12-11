// Stable remember-keys for "Always allow (this run)" permission grants.
// Outside-sandbox / absolute-path risks share one class key so encapsuling
// sources outside the project does not re-prompt on every different command.

import type { ApprovalRequest } from "../tools/registry";

/**
 * Tools whose approval binds ONE exact request. These can never be satisfied
 * by a per-run "Full Access" grant and can never be remembered as a standing
 * "Always allow (this run)" class: consent for self-modification and for
 * authority-granting activation is given per change, after a full explanation,
 * and is not transferable to a later request. Evolve Mode's whole premise is
 * that a change is implemented only once a human has seen that exact change.
 *
 * skill_save is here for the same reason at a smaller scale: a skill is durable
 * knowledge that changes what every later run sees, so a blanket grant must not
 * write one silently. The dialog shows the whole SKILL.md.
 */
export const EXPLICIT_CONSENT_TOOLS: ReadonlySet<string> = new Set([
  "self_apply",
  "self_build",
  "gate_activate",
  "skill_save",
]);

export function requiresExplicitConsent(tool: string): boolean {
  return EXPLICIT_CONSENT_TOOLS.has(String(tool || ""));
}

/** Stable JSON for exact tool+args fallback keys. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}

export function approvalRememberKey(req: ApprovalRequest): string {
  const reason = String(req.reason ?? "");
  const summary = String(req.summary ?? "");
  const tool = String(req.tool ?? "");
  if (requiresExplicitConsent(tool)) {
    // Unreachable as a memory key by design: the loop never consults or
    // stores a remembered grant for these tools. A unique key keeps any
    // future caller from accidentally collapsing two distinct consents.
    return `${tool}:explicit:${stableStringify(req.args ?? {})}:${summary}`;
  }
  if (
    /outside the project|absolute path outside|outside the project sandbox|escapes/i.test(
      reason,
    ) ||
    /outside the project|absolute path outside/i.test(summary)
  ) {
    return `${tool || "*"}:risk:outside-sandbox`;
  }
  if (/touches a protected system location/i.test(reason)) {
    return `${tool || "*"}:risk:system-path`;
  }
  if (tool === "skill_save") {
    return "skill_save:risk:write";
  }
  if (tool === "browse_page" || tool === "research_page" || tool === "research_walk") {
    return `${tool}:risk:network-browse`;
  }
  if (/navigates the network browser/i.test(reason)) {
    return `${tool || "*"}:risk:network-browse`;
  }
  if (tool === "delete_file" || tool.startsWith("git_")) {
    return `${tool}:risk:mutating`;
  }
  if (tool.startsWith("custom_")) {
    return `${tool}:risk:custom`;
  }
  return `${tool}:${stableStringify(req.args ?? req.summary)}`;
}

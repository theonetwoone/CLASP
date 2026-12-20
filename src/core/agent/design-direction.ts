// Connect observations to design decisions. Preserve the source and explain what was adapted or
// deliberately rejected.

import type { DeliveryEvidence, DeliveryGateResult } from "./delivery-gate";
import { registrableDomain } from "../research/satisfaction";

/** Two refusals already taught the bar; a third would only burn the run. */
export const DESIGN_DIRECTION_MAX_REFUSALS = 2;

/**
 * The block served once the first design source observation exists, before composing.
 *
 * "Once" matters: served again after every observation it becomes boilerplate the model skims; the
 * DIRECTION record itself is written once and amended only when the direction actually changes. The
 * finish assessment must name the source(s), which is the checkable half of the same requirement.
 */
export function renderDesignDirectionBlock(openBrief = false): string {
  return [
    "## DESIGN DIRECTION",
    "Use run_notes to connect the observations to this brief. Keep it short and revise it when better evidence appears.",
    ...(openBrief ? [
      "For choices the user left open, challenge your first idea with a genuinely different premise. If there is no subject, choose something the visitor can actually explore or do. Compare what drives the composition and how the interaction would work in each. Favor the concept that loses the most meaning if its content is swapped out. In your note name the decisive difference and the observation that informed it. Keep this comparison off the page.",
    ] : []),
    "CONCEPT — What should the audience perceive or accomplish? Let the subject and explicit constraints guide the structure.",
    "TRANSFER — Link an observed relationship to its source domain and explain its effect. Trace the relevant evidence across scale, timing, input and media where available. Distinguish measurements from guesses.",
    "Preserve requested fidelity. For inspiration compare the effect with a subject-led alternative. Reuse only what helps. If combining sources, check for competing focal points, gestures or clocks. Keep the interaction's purpose across devices and the existing stack.",
    "Check the result in the relevant state. Compare what actually changed against what you expected. Trace a mismatch to its cause before tuning it.",
    "The finish assessment must name the source domain(s) and explain what the evidence changed or why the source was set aside.",
  ].join("\n");
}

/**
 * Opened design-source domains for this run. Prefers the design-language record's own sources (the
 * ones whose measurements were actually served), restricted to pages that can inform a look:
 * primary/secondary evidence. Falls back to the research ledger for the same classes.
 */
function openedDesignSourceDomains(ev: DeliveryEvidence): string[] {
  const out = new Set<string>();
  for (const source of ev.designLanguage?.sources ?? []) {
    if (!source) continue;
    if (source.class !== "primary" && source.class !== "secondary") continue;
    const domain = registrableDomain(String(source.domain || source.url || ""));
    if (domain) out.add(domain);
  }
  if (out.size === 0) {
    for (const source of ev.researchSources ?? []) {
      if (!source) continue;
      if (source.class !== "primary" && source.class !== "secondary") continue;
      const domain = registrableDomain(String(source.domain || source.url || ""));
      if (domain) out.add(domain);
    }
  }
  return [...out];
}

/** Labels too generic to count as "naming the source" when matched bare in prose. */
const GENERIC_LABELS = new Set([
  "www", "design", "studio", "web", "site", "page", "media", "digital",
  "creative", "agency", "brand", "art", "the", "blog", "portfolio", "editorial",
]);

/**
 * Does the prose name this domain? Matches the registrable domain / host (case-insensitive) and,
 * leniently, the site's own name ("Beamroom's split header") so a model is not refused for writing
 * the brand rather than the URL. The point of the gate is attributability, not URL formatting.
 */
function namesDomain(text: string, domain: string): boolean {
  const lower = text.toLowerCase();
  if (!domain) return false;
  const dotted = new RegExp(`(^|[^a-z0-9-])${domain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9-])`);
  if (dotted.test(lower)) return true;
  const label = domain.split(".")[0] || "";
  if (label.length < 4 || GENERIC_LABELS.has(label)) return false;
  return new RegExp(`\\b${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(lower);
}

/**
 * THE FINISH CHECK: design sources were opened, but the delivery names none of them.
 *
 * Fires only when all of these hold:
 *   · this is an open-UI/design ask (`ev.openUiAsk`);
 *   · a design-research look was actually observed (`ev.designLanguage.sources.length > 0`);
 *   · at least one opened primary/secondary design-source domain exists;
 *   · neither the finish assessment nor the summary names any of those domains.
 * Inert otherwise (no design sources, no open-UI ask, stance "off", revert switch, refusal budget
 * spent).
 */
export function assessDesignDirectionGate(
  ev: DeliveryEvidence,
  assessment: string | undefined,
  summary: string | undefined,
): DeliveryGateResult {
  if (process.env.CLASP_REVERT_DESIGN_DIRECTION === "1") return { ok: true };
  if (ev.researchStance === "off") return { ok: true };
  if ((ev.directionAttempts ?? 0) >= DESIGN_DIRECTION_MAX_REFUSALS) return { ok: true };
  if (!ev.openUiAsk) return { ok: true };
  if ((ev.designLanguage?.sources?.length ?? 0) === 0) return { ok: true };

  const domains = openedDesignSourceDomains(ev);
  if (domains.length === 0) return { ok: true };

  const text = `${assessment ?? ""}\n${summary ?? ""}`;
  if (domains.some((domain) => namesDomain(text, domain))) return { ok: true };

  const named = domains.slice(0, 4).join(", ");
  return {
    ok: false,
    code: "design-direction",
    message:
      "finish not accepted yet: this run opened design source(s) (" +
      `${named}) and served their measurements, but the finish assessment and summary name none of ` +
      "them — so the delivery does not show which observation informed which decision. That is how " +
      "research ends up as raw CSS/DOM facts recorded after the concept was already chosen.\n" +
      "Name a source in the assessment and explain what changed because of the observation or why you set it aside.",
  };
}

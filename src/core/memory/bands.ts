// 4+2 semantic accessors over legacy Cue/Grasp/Enact/experience/Anchor storage.
// B0–B3 + E (+ A via archive). Dual-read: prefer band aliases when present.

import type { Capsule, LayerKey, ServeIntent } from "./capsule";
import { renderExactAtoms, type ExactAtom } from "./exact";
import { flattenB2, flattenB3 } from "./schemas";

/** Reconstruction bands (hot) + exact plane (cold, audit/formal only). */
export type Band = "B0" | "B1" | "B2" | "B3" | "E";

export type DepthGrade = "D0" | "D1" | "D2" | "D3";

/** Legacy Layer enum ordinals — avoid runtime import cycle with capsule.ts. */
const LAYER_ORD = {
  Trigger: 0,
  Essence: 1,
  Procedure: 2,
  Experience: 4,
  Evidence: 5,
} as const;

/** Legacy facet key ↔ band. */
export const BAND_TO_KEY: Record<Band, LayerKey | "exactAtoms"> = {
  B0: "trigger", // Cue
  B1: "essence", // Grasp
  B2: "procedure", // Enact
  B3: "experience", // Calibration (legacy column name)
  E: "exactAtoms",
};

export const KEY_TO_BAND: Partial<Record<LayerKey, Band>> = {
  trigger: "B0",
  essence: "B1",
  procedure: "B2",
  experience: "B3",
  evidence: "E", // Anchor pointers live beside E; exact atoms are separate
};

export const BAND_LABELS: Record<Band, string> = {
  B0: "cue",
  B1: "grasp",
  B2: "enact",
  B3: "calibration",
  E: "exact",
};

/** Depth grade → max band served (E never via D0–D3 alone). */
export function maxBandForDepth(d: DepthGrade): Band {
  switch (d) {
    case "D0":
      return "B0";
    case "D1":
      return "B1";
    case "D2":
      return "B2";
    case "D3":
      return "B3";
    default:
      return "B1";
  }
}

export function depthForIntent(intent: ServeIntent): DepthGrade {
  switch (intent) {
    case "spark":
      return "D1";
    case "perform":
      return "D2";
    case "harden":
      return "D3";
    case "audit":
      return "D3"; // E appended separately on audit
    default:
      return "D1";
  }
}

export function bandToLayer(band: Band): number {
  switch (band) {
    case "B0":
      return LAYER_ORD.Trigger;
    case "B1":
      return LAYER_ORD.Essence;
    case "B2":
      return LAYER_ORD.Procedure;
    case "B3":
      return LAYER_ORD.Experience;
    case "E":
      return LAYER_ORD.Evidence;
    default:
      return LAYER_ORD.Essence;
  }
}

/** Dual-read: optional band aliases on raw JSON fold into legacy fields. */
export function applyBandAliases(raw: Record<string, unknown>): Record<string, unknown> {
  const out = { ...raw };
  const pick = (band: Band, legacy: string): void => {
    const alias = out[band];
    if (typeof alias === "string" && alias.trim() && !String(out[legacy] ?? "").trim()) {
      out[legacy] = alias;
    }
  };
  pick("B0", "trigger");
  pick("B1", "essence");
  pick("B2", "procedure");
  pick("B3", "experience");
  // E may be string (legacy) or structured exactAtoms — handled in normalizeCapsule
  if (typeof out.E === "string" && out.E.trim() && !String(out.evidence ?? "").trim()) {
    out.evidence = out.E;
  }
  return out;
}

/**
 * Legacy fields can be a stored flattening, a separately authored instruction,
 * or both. Preserve independent text and all typed branches. Do not feed the
 * storage flattener back into a prompt: it selects one shape and limits lists.
 * The comparison is exact, never a guess about equivalent meaning.
 */
function enactContent(capsule: Capsule): string {
  const legacy = capsule.procedure ?? "";
  const b = capsule.b2;
  if (!b) return legacy;
  const parts = new Set<string>();
  const add = (value?: string): void => { if (value?.trim()) parts.add(value); };
  if (legacy.trim() !== flattenB2(b).trim()) add(legacy);
  add(b.body);
  add(b.steps?.map((step, index) => `${index + 1}. ${step}`).join("\n"));
  add(b.beats?.map(beat => `${beat.name}: ${beat.what}`).join("\n"));
  add(b.claims?.map(c => `claim: ${c.claim}${c.warrant ? ` (warrant: ${c.warrant})` : ""}`).join("\n"));
  add(b.causalLinks?.map(c => `${c.from} → ${c.to}${c.because ? ` because ${c.because}` : ""}`).join("\n"));
  add(b.formalSteps?.map((step, index) => `${index + 1}. ${step}`).join("\n"));
  if (b.embodimentRequired || capsule.embodimentRequired) add("Embodiment required.");
  for (const [label, items] of [
    ["source_supported", b.calibration?.source_supported],
    ["unresolved", b.calibration?.unresolved],
    ["uncertainty", b.uncertainty],
    ["inferences", b.inferences?.map(i => `${i.claim}${i.because ? ` (because: ${i.because})` : ""}`)],
  ] as const) {
    if (items?.length) add(`${label}:\n${items.map(item => `- ${item}`).join("\n")}`);
  }
  return [...parts].join("\n");
}

/** When only a branch fits beside Enact, keep its stated limits and recovery together. */
export function boundaryContent(capsule: Capsule): string {
  const b = capsule.b3;
  return b ? flattenB3({
    body: "",
    boundaries: b.boundaries,
    failureModes: b.failureModes,
    counterexamples: b.counterexamples,
    terminalConditions: b.terminalConditions,
    unresolved: b.unresolved,
    epistemicTags: b.epistemicTags,
    recovery: b.recovery,
  }) : "";
}

/** Keep multiline values verbatim, with metadata outside the value's last line. */
export function exactContent(atoms: readonly ExactAtom[]): string {
  return atoms.map(atom => {
    if (!/[\r\n]/.test(atom.value)) return renderExactAtoms([atom]);
    const header = renderExactAtoms([{ ...atom, value: "" }]).trimEnd();
    return `${header}\n${atom.value}`;
  }).join("\n");
}

/** Human-readable projection only. Storage, canonical hashes and embeddings stay unchanged. */
export function bandContent(capsule: Capsule, band: Band): string {
  switch (band) {
    case "B0":
      return capsule.trigger ?? "";
    case "B1":
      return capsule.essence ?? "";
    case "B2":
      return enactContent(capsule);
    case "B3": {
      const legacy = capsule.experience ?? "";
      const structured = capsule.b3 ? flattenB3(capsule.b3) : "";
      if (!structured) return legacy;
      if (!legacy.trim() || legacy.trim() === structured || legacy.trim() === capsule.b3?.body?.trim()) return structured;
      return `${legacy}\n${structured}`;
    }
    case "E":
      return [capsule.evidence, exactContent(capsule.exactAtoms || [])].filter(Boolean).join("\n");
    default:
      return "";
  }
}

// ---------------------------------------------------------------------------
// Receiver-relative depth (theory C2/C3)
// ---------------------------------------------------------------------------

/**
 * What a receiver IS, in the only terms serve can observe.
 *
 * `tier` is the receiver's capability class; `novice` marks a receiver with no calibration
 * profile (nothing measured), which the theory treats like a weak one: it needs structure.
 * Both default to the standard case, so an uncalibrated harness serves exactly what it serves
 * today.
 */
export interface ReceiverSignals {
  tier?: ReceiverTier;
  /** No calibration profile for this receiver — nothing has been measured about it. */
  novice?: boolean;
}

export type ReceiverTier = "strong" | "standard" | "weak";

/** Which serve bands a receiver gets, plus whether it is handed worked examples. */
export interface ReceiverServePlan {
  bands: Band[];
  exemplars: boolean;
  /** Why this plan — stated, never implied, and reported in the receipt. */
  reason: string;
}

/**
 * The full content-field sequence, in the theory's order: cue, grasp, enact, calibration,
 * exact. The exemplar field rides beside it (see `ReceiverServePlan.exemplars`) rather than
 * taking an ordinal, so this stays the band order every existing caller already knows.
 */
const ALL_BANDS: Band[] = ["B0", "B1", "B2", "B3", "E"];

/**
 * RECEIVER-RELATIVE DEPTH — which bands a given receiver gets.
 *
 * Theory (Storage & Trigger §3): *"A strong model can often reconstruct from B0+B1… A weaker
 * model or novice receiver receives B2 and selected B3 branches, because it needs explicit
 * structure, examples."* Criticism C2 is that "prefix depth packs cannot express real serving
 * needs" and C3 that "the capability delta is receiver-relative" — so the plan is a pure
 * function of the receiver, not a constant.
 *
 * This is the SINGLE selector for serve depth. It does not duplicate `intentForDose` +
 * `maxLayerForIntent`; it states their decision explicitly and adds the one thing they cannot
 * express — the exemplar field (paper C4). Callers that do not pass a receiver keep the old
 * automatic path byte for byte, which is what makes this additive and revert-proof.
 */
export function bandsForReceiver(opts: {
  /** Receiver capability signal. Omitted → derived from `dose` (see below). */
  tier?: ReceiverTier;
  /** `compact` (terse) → strong · `standard` → standard · `detailed` → weak. */
  dose?: "compact" | "standard" | "detailed";
  /** Explicit novice flag; forces the weak plan even when a tier says otherwise. */
  novice?: boolean;
} = {}): ReceiverServePlan {
  const tier: ReceiverTier = opts.tier ?? tierForDose(opts.dose);
  if (opts.novice === true) {
    return {
      bands: [...ALL_BANDS],
      exemplars: true,
      reason: "novice receiver (no calibration): explicit structure plus worked examples",
    };
  }
  if (tier === "weak") {
    return {
      bands: [...ALL_BANDS],
      exemplars: true,
      reason: "weak receiver: needs explicit structure and examples to reconstruct",
    };
  }
  if (tier === "strong") {
    return {
      bands: ["B0", "B1"],
      exemplars: false,
      reason: "strong receiver: reconstructs from B0+B1, so examples are withheld",
    };
  }
  return {
    bands: [...ALL_BANDS],
    exemplars: false,
    reason: "standard receiver: automatic band depth, examples only on request",
  };
}

/** The receiver class implied by the caller's dose. Stated here so serve and receipts agree. */
export function tierForDose(dose?: "compact" | "standard" | "detailed"): ReceiverTier {
  if (dose === "compact") return "strong";
  if (dose === "detailed") return "weak";
  return "standard";
}

/**
 * Which of a receiver's planned bands carry anything for THIS task — the "selected branches"
 * half of C3, and what a reconstruction receipt should report. An empty band is not served just
 * because it is planned; exporters and probes use this to measure the selection rather than
 * assert it.
 */
export function planBandsWithContent(
  capsule: Capsule,
  plan: ReceiverServePlan,
): Array<{ band: Band; chars: number }> {
  return plan.bands
    .map((band) => ({ band, chars: bandContent(capsule, band).trim().length }))
    .filter((entry) => entry.chars > 0);
}

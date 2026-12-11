// Horizontal capsule scaling for large or relational sources. Heuristic source
// classification is routing metadata only; semantic reconstruction owns the
// actual boundaries and whether a shared spine is needed.

export type NarrativeClass = "instrumental" | "literary" | "historical" | "mixed" | "non_narrative";

export interface MacroSituationModel {
  /** Opening boil — spoil-complete for the whole. */
  opening: string;
  /** Who wants what / stakes. */
  situation: string;
  /** Through-line (B0 cue for the spine). */
  cue: string;
  /** Grasp of the whole (B1). */
  grasp: string;
  /** Story moves / acts (B2 narrative shape). */
  enactBeats: Array<{ name: string; what: string }>;
  /** Calibration/closure (B3 optional). */
  scarHint?: string;
  /** Spoil-complete probe passed? */
  spoilComplete: boolean;
  classification: NarrativeClass;
}

export function classifyNarrativeSource(label: string, sample: string, goal?: string): NarrativeClass {
  const blob = `${label}\n${goal || ""}\n${sample.slice(0, 2000)}`.toLowerCase();
  if (
    /\b(how to|tutorial|api|manual|procedure|install|config|techniques?|handbook|guidebook|reference)\b/.test(
      blob,
    )
  ) {
    return "instrumental";
  }
  if (/\b(history|historical|chronicle|war of|biography)\b/.test(blob)) {
    return "historical";
  }
  if (/\b(novel|story|once upon|protagonist|plot|fiction|tale)\b/.test(blob)) {
    return "literary";
  }
  if (/\b(chapter|act |scene )\b/.test(blob) && sample.length > 4000) {
    return "mixed";
  }
  return "non_narrative";
}

/**
 * Lightweight structural hint only. Receiver reconstruction, not English
 * keywords or a fixed length range, determines whether a narrative spine is
 * spoil-complete for its intended receiver.
 */
export function assessSpoilComplete(opening: string, situation: string): boolean {
  return !!opening.trim() && !!situation.trim();
}

/**
 * Build editorial guidance block for ingest brief.
 * Instrumental manuals still need a FAMILY spine (domain situation model) before
 * depth technique cards — not a literary story spine, but coalition scale via graph.
 */
export function macroBeforeMicroBrief(classification: NarrativeClass, sampleLen = 0): string {
  if (classification === "instrumental" || classification === "non_narrative") {
    return [
      `## Horizontal coalition hint (${classification})`,
      `This pass contains ${sampleLen} characters; size alone does not determine capsule count or band length.`,
      `If several independently activatable capabilities share a source-wide model, preserve that shared context once as role=spine and link natural role=depth/micro boundaries to it.`,
      `If the source contains one coherent capability, one capsule may be correct. If it contains many, continue coverage and create as many linked capsules as reconstruction requires.`,
      `Do not manufacture a spine, fixed family list, step count, or yield target merely to satisfy a heuristic.`,
    ].join("\n");
  }
  return [
    `## Narrative/historical coalition hint (${classification})`,
    `Preserve a source-wide situation/arc/closure model as role=spine when the intended receiver must understand the whole before local episodes or claims make sense.`,
    `Use B0 for recognition, B1 for the irreducible whole, polymorphic B2 beats/relations, B3 for closure/boundaries/variants/uncertainty, and E for exact anchors.`,
    `Create linked depth/micro capsules only at natural independently useful boundaries. Receiver reconstruction decides whether the whole and its relations survive; no fixed beat or capsule count applies.`,
  ].join("\n");
}

export function buildMacroFromKept(fields: {
  title: string;
  trigger: string;
  essence: string;
  procedure?: string;
  classification?: NarrativeClass;
}): MacroSituationModel {
  const beats = String(fields.procedure ?? "")
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = l.match(/^([^:]+):\s*(.+)$/);
      return m ? { name: m[1].trim(), what: m[2].trim() } : { name: "beat", what: l };
    });
  const classification = fields.classification ?? "literary";
  const spoilComplete = assessSpoilComplete(fields.essence, fields.trigger);
  return {
    opening: fields.essence,
    situation: fields.trigger,
    cue: fields.trigger,
    grasp: fields.essence,
    enactBeats: beats,
    spoilComplete,
    classification,
  };
}

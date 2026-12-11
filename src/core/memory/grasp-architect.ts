// GRASP Capsule Architect — canonical reconstructive constitution + output
// contract for any ingest provider. This is intentionally domain/media neutral.

/** Stable principles — capability reconstruction, not miniature documents. */
export function graspArchitectConstitution(): string {
  return [
    "## GRASP ARCHITECT CONSTITUTION",
    "1. Derive a source contract from the user's purpose: what must a source-removed receiver still recognize, explain, perform, diagnose, teach, transfer, retell, verify, or relearn?",
    "2. Normalize every medium into one evidence ledger before abstraction. Preserve anchors and relationships across sections, frames, speakers, tables, code, diagrams, and time spans.",
    "3. Compile consequences of learning, not shortened source wording. Organize by independently reconstructable meaning/capability, not by arbitrary chunks or target counts.",
    "4. Use the same semantic 4+2 roles at every scale: B0 activation, B1 essence, polymorphic B2 reconstruction, B3 calibration, E exactness, A archive/lineage.",
    "5. Fixed roles have no rigid payload quota. Scale horizontally through linked spine/depth/micro coalitions when a source has multiple meaningful boundaries.",
    "6. Preserve exact atoms (numbers, formulas, quotations, code, identifiers, measurements, citations) losslessly in E with durable source anchors.",
    "7. Mark observation, inference, uncertainty, source conflict, variants, exceptions, and missing coverage explicitly. Do not invent continuity to look complete.",
    "8. Preserve typed cross-band and cross-capsule relations. Similar vocabulary is not enough to merge; removal is allowed only when it does not reduce promised reconstruction.",
    "9. Evaluate with a fresh receiver that sees only the capsule and a separate semantic judge that compares the reconstruction with the source contract.",
    "10. Repair only deficient bands/edges. Stop at the shallowest source-grounded representation that passes for the intended receiver and tasks.",
  ].join("\n");
}

/** Machine-facing output contract matching CLASP Cue/Grasp/Enact + GRASP bands. */
export function graspArchitectOutputContract(): string {
  return [
    "## GRASP OUTPUT CONTRACT (compile into memory_propose)",
    "For each kept capsule map:",
    "- B0 / Cue (trigger): recognition/activation conditions, identity, and exclusions.",
    "- B1 / Grasp (essence): the shortest correct orientation and governing mechanism needed for the promised tasks.",
    "- B2 / Enact (procedure and/or b2): the source-appropriate generative model — procedure, causal graph, argument, narrative beats, formal derivation, or another explicit structure.",
    "- B3 / calibration (experience and/or b3): boundaries, variants, failure/recovery, counterexamples, terminal conditions, perceptual targets, unresolved points, and epistemic tags. Source-supported calibration is valid; lived outcomes must be labelled lived.",
    "- E / Exact: lossless exact atoms from CONTENT with durable anchors (no local disk paths). Do not truncate an atom merely to meet a band-length preference.",
    "- evidence/Anchor: title, site, page, sha256, https — never absolute file paths.",
    "- sliceIdentity (depth/micro required): one line — sourceRef (page/section/timecode/URL#frag)",
    "  + 'owns capability: …'. Also set coversFamilies to the inventory family this card covers.",
    "",
    "Proposal-level decision_record (required when discarding or making non-obvious keeps):",
    "  [{ decision, subject, reason }] identifying the reconstruction or boundary consequence.",
    "Discarded entries need non-empty reason.",
    "Store via memory_propose({ sourceHandle, kept, discarded, decisionRecord, capabilityFamilies }). The current-run handle resolves the finalized notebook contract and retained evidence map; never reconstruct those large objects in tool JSON.",
  ].join("\n");
}

/** Full block appended to INGEST BRIEF (constitution + contract). */
export function graspArchitectBriefBlock(): string {
  return [graspArchitectConstitution(), "", graspArchitectOutputContract()].join("\n");
}

/** True if text looks like the architect contract (for smokes). */
export function looksLikeGraspArchitectBrief(text: string): boolean {
  const t = String(text || "");
  return (
    /GRASP ARCHITECT CONSTITUTION/i.test(t) &&
    /GRASP OUTPUT CONTRACT/i.test(t) &&
    /decision_record|decisionRecord/i.test(t) &&
    /B0|Cue/i.test(t) &&
    /B2|Enact/i.test(t) &&
    /sliceIdentity|slice identity/i.test(t)
  );
}

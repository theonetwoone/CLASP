// THE DECLARED EVIDENCE CLASS — a tool's own `semantics.evidenceType`, read as a class.
//
// WHY THIS EXISTS
//
// Every consumer of "is this call a render proof / a verification / which kind of evidence is this"
// used to answer with a HARDCODED NAME LIST: `verify_ui || inspect_artifact` in the loop's post-write
// proof branch, `inspect_artifact | verify_ui | visual_before_capture` in the evidence store's kind,
// `browse_page | research_page | inspect_artifact | verify_ui` in the working set's observation class,
// `run_tests | inspect_artifact | verify_ui` in the event mapper.
//
// MEASURED, and it is self-inflicted. D3 shipped `verify_states` — three device classes x named
// sections x interaction-reachable states, strictly more render evidence than `verify_ui` produces —
// and it declares `evidenceType: ["render","browser-state"]` in its own registration. A run that proves
// its UI with it records `verifyUiAfterLastWrite: false` and `verifyUiShotPaths: []`, and the delivery
// gate then refuses that run with
//
//   "finish not accepted yet: UI delivery requires verify_ui AFTER your latest write/edit this run.
//    Capture shots, judge fidelity vs the ask (and attachments when present), then finish. Soft
//    'looks good' without verify_ui is rejected."
//
// because the gate's input set was a NAME LIST rather than what the tool declares about itself.
//
// WHAT IT IS NOT. Not a second taxonomy, not a gate, no new refusal, no threshold. It reads one existing
// field whose vocabulary is a closed union (`ToolEvidenceType`) and answers a class question about it.
// What changes is WHICH CALLS can satisfy a condition a gate ALREADY had.
//
// THE DECLARED-VALUE -> CLASS MAPPING, and why (the vocabulary is `ToolEvidenceType`):
//
//   * `render`         — a capture of a real rendered surface (pixels on disk). RENDER evidence.
//   * `browser-state`  — the live browser's own state and interaction trace. Classed with `render` for
//                        capture-shaped questions: both observe a RUNNING artifact, which is what
//                        "post-write render proof" means, as opposed to a claim about source text.
//   * `browser-action` exists in `EvidenceKind` (the kernel's vocabulary) but NOT in `ToolEvidenceType`,
//                        so a tool cannot declare it; an interaction trace is declared `browser-state`
//                        and maps to its own kernel kind there.
//   * `test`           — a command's verdict. VERIFICATION evidence, never render evidence: a passing
//                        test is not a picture of the page.
//   * `semantic-audit` — a judgment about the artifact. VERIFICATION evidence, never render PROOF:
//                        `judge_artifact` declares `["semantic-audit","render"]` and is merely ADVISED BY
//                        pixels it read, so its render declaration is not capture proof of the artifact.
//   * `source`, `code`, `document`, `tool` — the remaining values. They classify as themselves for the
//                        evidence KIND and are neither render proof nor verification.
//
// ADDITIVE BY CONSTRUCTION. A tool that declares nothing keeps today's behaviour EXACTLY: the name
// lists below are the PRE-EXISTING lists, kept verbatim, and every reader ORs the declared class with the
// fallback, so the declared path can only ever ADD a tool to a class, never remove one.
//
// REVERT SWITCH: `CLASP_REVERT_DECLARED_TOOL_CLASSES=1`, read INSIDE `declaredEvidenceKindsOf` — the one
// production function every reader below goes through, never at a call site. With it set, every declared
// class collapses to "nothing declared" and the pure name-list world is restored exactly.

import type { ToolSemantics, ToolEvidenceType } from "./registry";

/** Re-exported so a caller can hold the vocabulary without importing the registry (which imports this). */
export type { ToolEvidenceType, ToolSemantics };

export const DECLARED_TOOL_CLASSES_REVERT_ENV = "CLASP_REVERT_DECLARED_TOOL_CLASSES";

/** True when the name-list world has been restored by the switch. */
export function isDeclaredToolClassesReverted(): boolean {
  return process.env[DECLARED_TOOL_CLASSES_REVERT_ENV] === "1";
}

/**
 * The evidence types a tool DECLARED, or an empty list when it declared none (or the switch is set).
 *
 * THE SINGLE CHOKE POINT for the revert switch: every class reader below is derived from this function,
 * so the switch restores the whole name-list world at once and no call site has to know about it.
 */
export function declaredEvidenceKindsOf(
  semantics?: Partial<Pick<ToolSemantics, "evidenceType">>,
): ToolEvidenceType[] {
  if (isDeclaredToolClassesReverted()) return [];
  const declared = semantics?.evidenceType;
  return Array.isArray(declared) ? [...declared] : [];
}

/**
 * Tools that were classed by NAME before the declared classes existed — the PRE-EXISTING list, verbatim.
 *
 * `verify_states` IS DELIBERATELY ABSENT, and getting this wrong once is why the rule is written here:
 * the fallback is the *old* world, so it must contain exactly what the old world named. Listing a new
 * tool here would make `CLASP_REVERT_DECLARED_TOOL_CLASSES=1` a switch that reverts nothing — the new
 * tool would keep its new behaviour with the switch set. `verify_states` earns the class through its own
 * `evidenceType` declaration, and that is the only reason it has it.
 */
export const RENDER_PROOF_TOOL_NAMES: ReadonlySet<string> = new Set([
  "verify_ui",
  "inspect_artifact",
]);

/** `browse_page` is render evidence only when the call actually returned shots — never by name alone. */
export const RENDER_SHOT_TOOL_NAMES: ReadonlySet<string> = new Set(["browse_page"]);

/** True when the tool's own result shape says it returns CAPTURE SHOTS — what makes it render PROOF. */
export function resultShapeCarriesShots(
  semantics?: Partial<Pick<ToolSemantics, "resultShape">>,
): boolean {
  return /\bshots\b/i.test(String(semantics?.resultShape ?? ""));
}

/** Capture-shaped evidence: a rendered surface, or the live browser's own state. */
export function toolDeclaresCaptureKinds(
  semantics?: Partial<Pick<ToolSemantics, "evidenceType">>,
): boolean {
  return declaredEvidenceKindsOf(semantics).some(
    (kind) => kind === "render" || kind === "browser-state",
  );
}

/**
 * RENDER PROOF — what the delivery gate's post-write condition has always accepted.
 *
 * Declared: capture-shaped evidence AND a result shape that carries shots. The second half is what keeps
 * this from becoming a loophole: a tool that merely PRODUCES or ADVISES ON pixels (a generated-media
 * tool declaring `render`, an auditor declaring `["semantic-audit","render"]`) cannot become UI delivery
 * proof. `verify_states` passes on its own declaration; `judge_artifact` does not; the two-name fallback
 * keeps every pre-existing tool exactly as it was.
 */
export function toolDeclaresRenderProof(
  name: string,
  semantics?: Partial<Pick<ToolSemantics, "evidenceType" | "resultShape">>,
): boolean {
  if (toolDeclaresCaptureKinds(semantics) && resultShapeCarriesShots(semantics)) return true;
  return RENDER_PROOF_TOOL_NAMES.has(String(name || ""));
}

/**
 * VERIFICATION — the tool answers "did this work?" rather than acquiring new material.
 *
 * `test` (a command's verdict) and `semantic-audit` (a judgment about the work) are the two declared
 * values that mean that. Render proof is a verification too, so a capture-shaped declaration ORs in.
 * The fallback is deliberately the small set the loop already special-cased by name.
 */
export function toolDeclaresVerification(
  name: string,
  semantics?: Partial<Pick<ToolSemantics, "evidenceType" | "resultShape">>,
): boolean {
  const declared = declaredEvidenceKindsOf(semantics);
  if (
    declared.some((kind) => kind === "test" || kind === "semantic-audit") ||
    toolDeclaresCaptureKinds(semantics)
  ) {
    return true;
  }
  return name === "run_tests" || RENDER_PROOF_TOOL_NAMES.has(String(name || ""));
}

/**
 * THE REVERT EXIT for the network-read widening, read HERE rather than at a call site.
 */
export const NETWORK_READ_OBSERVATION_REVERT_ENV = "CLASP_REVERT_NETWORK_READ_OBSERVATIONS";

/**
 * A READ ACROSS THE NETWORK IS STILL A READ — MEASURED, and it cost a research turn.
 *
 * `browse_page` was deferred after an unrelated `edit_file` in the same batch
 * (`run_mur69b4c_a1i2z0`, 2026-10-02, seq 368): the model waited a whole turn to look at a page whose
 * URL no workspace mutation can invalidate. The rule that dropped it was written for calls whose
 * JUDGEMENT depends on pre-mutation state — a `run_command` build against half-applied changes, a
 * `memory_write` conclusion — and it kept every call with a `network` effect.
 *
 * A tool that mutates nothing, is not dangerous, declares `network` (optionally with `none`) and
 * PRODUCES EVIDENCE rather than persisting a conclusion has no stale judgement to lose: it reads the
 * world, and reading it after the mutation reads a fresher world. Everything else keeps the deferral:
 * `process`, `persistent-memory`, `approval`, and any tool that mutates or is dangerous.
 *
 * It lives here, beside the other declaration readers, because it answers the same kind of question —
 * what does this tool say about itself? — and because a check can drive it directly.
 */
export function networkReadIsObservation(
  semantics?: Partial<Pick<ToolSemantics, "evidenceType" | "sideEffects">>,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (String(env[NETWORK_READ_OBSERVATION_REVERT_ENV] || "").trim() === "1") return false;
  const effects = semantics?.sideEffects ?? [];
  if (!effects.length) return false;
  if (!effects.every((effect) => effect === "network" || effect === "none")) return false;
  const evidence = semantics?.evidenceType ?? [];
  return evidence.some(
    (kind) => kind === "source" || kind === "render" || kind === "browser-state" || kind === "document",
  );
}

/** A name with no registry handle in scope: the fallback answers, and nothing else changes. */export function toolDeclaresRenderProofByName(name: string): boolean {
  return RENDER_PROOF_TOOL_NAMES.has(String(name || ""));
}

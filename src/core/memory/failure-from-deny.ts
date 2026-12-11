// Distill finish-denial scars into pending kind=failure capsules (paper §13.2).
// Deterministic — no LLM. Pending until human approve so bad denials don't poison serve.

import {
  Capsule,
  newCapsuleId,
  normalizeCapsule,
} from "./capsule";
import { MemoryBackend } from "./store";
import { assessCapsuleQuality } from "./quality";

export interface FinishDenialDistillInput {
  reason: string;
  task: string;
  denyCount: number;
  runId?: string;
}

/** Classify denial text into a short problem-signature cue. */
export function denialProblemSignature(reason: string): string {
  const r = String(reason || "").toLowerCase();
  if (/stock\s*ui|token-clone|tailwind|cdn collage|glass\s*\+?\s*neon/i.test(r)) {
    return "finish denied stock UI theater tailwind glass neon cyber palette";
  }
  if (/fidelity|screenshot|attachment|clasp-attach|subject/i.test(r)) {
    return "finish denied attachment fidelity screenshot clone mismatch";
  }
  if (/near-identical|micro-tweak|lazy|still near-identical/i.test(r)) {
    return "finish denied lazy micro-tweak after denial rewrite required";
  }
  if (/seek deeper help|research is required|eager stance/i.test(r)) {
    return "finish denied missing research or help after denial";
  }
  if (/step gate|step-scoped|verify_ui AFTER|only 0 step/i.test(r)) {
    return "finish denied step-scoped todo without verify mark";
  }
  if (/ask(ed)? delta|fold|scroll/i.test(r)) {
    return "finish denied missing fold scroll ask delta";
  }
  if (/redesign|thrash/i.test(r)) {
    return "finish denied redesign thrash full page rewrite";
  }
  if (/baseline|standard|expectations/i.test(r)) {
    return "finish denied baseline standard expectations review";
  }
  return "finish denied delivery gate craft honesty";
}

function bandHint(reason: string): "B0" | "B1" | "B2" | "B3" | "E" {
  const r = String(reason || "").toLowerCase();
  if (/stock|fidelity|delta|fold|structure|composition|recreation/i.test(r)) return "B2";
  if (/research|help|baseline|standard/i.test(r)) return "B0";
  if (/micro-tweak|near-identical|lazy/i.test(r)) return "B3";
  return "B2";
}

/**
 * Build a situated failure capsule from a finish denial.
 * Essence = what to do/decide/avoid next; experience = scar with denial excerpt.
 */
export function draftFinishDenialFailure(input: FinishDenialDistillInput): Capsule {
  const reason = String(input.reason || "").replace(/\s+/g, " ").trim().slice(0, 600);
  const task = String(input.task || "").replace(/\s+/g, " ").trim().slice(0, 200);
  const cue = denialProblemSignature(reason);
  const band = bandHint(reason);
  const title = `Delivery denial: ${cue.replace(/^finish denied\s+/i, "").slice(0, 64)}`;
  const essence = [
    `When finish is denied for this signature, repair ${band} — do not thrash a full redesign.`,
    "Re-read the denial criterion, then CHOOSE the smallest criterion-relevant action instead of a",
    "broad ban or a rewrite, and collect the evidence that criterion accepts before finishing again.",
  ].join(" ");
  const procedure = [
    "1. Name the failing gate criterion from the denial (one sentence).",
    "2. Choose the smallest useful action: inspect, research, edit, test, steer, or repair according to the criterion.",
    "3. Preserve unrelated behavior and scope while making the required correction.",
    "4. Record acceptable evidence for the criterion, then ask the fresh semantic auditor to reassess it.",
  ].join("\n");
  const experience = [
    `• deny #${input.denyCount}${input.runId ? ` run ${input.runId}` : ""}: ${reason.slice(0, 280)}`,
    task ? `• task: ${task}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return normalizeCapsule({
    id: newCapsuleId(),
    kind: "failure",
    title,
    trigger: cue,
    essence,
    procedure,
    context: "",
    experience,
    evidence: input.runId
      ? `run:${input.runId} · finish-denial distill`
      : "finish-denial distill · session scar",
    baseDependencies: [],
    relatedIds: [],
    confidence: 0.7,
    uses: 0,
    wins: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    status: "pending",
    sourceSchema: "procedure",
    role: "claim",
    reconstructionContract: {
      receiver: "self",
      taskFamilies: ["decide", "compose"],
      promisedGrades: ["R0", "R1", "R2"],
      risk: "medium",
      note: "auto-distilled from finish denial — approve only if still useful",
    },
    exactAtoms: [
      { kind: "calibration", value: "denial criterion named before rewrite" },
      { kind: "uncertainty", value: "exact pixel delta vs attach may be unmeasured" },
      { kind: "threshold", value: "surgical fix of named gate only" },
      { kind: "quote", value: reason.slice(0, 120) || "finish denied", label: "denial-excerpt" },
    ],
    b2: {
      shape: "procedure",
      body: procedure,
      steps: [
        "Name the failing gate criterion from the denial (one sentence).",
        "Choose the smallest useful inspect, research, edit, test, steer, or repair action.",
        "Preserve unrelated behavior and scope while making the required correction.",
        "Record criterion-acceptable evidence, then request a fresh semantic audit.",
      ],
      calibration: {
        source_supported: ["denial names a criterion", "criterion requires matching evidence before re-finish"],
        unresolved: ["whether the next attempt needs research vs local edit"],
      },
    },
    b3: {
      body: experience,
      recovery: "Surgical fix of the named criterion — not another full-page redesign.",
    },
  });
}

/**
 * Upsert a pending failure capsule for this denial signature.
 * Dedupes by trigger overlap so thrash runs don't flood the store.
 */
export function recordFinishDenialFailure(
  store: MemoryBackend,
  input: FinishDenialDistillInput,
): { id: string | null; created: boolean; skipped?: string } {
  // THE REVERT PROOF'S OWN EXIT. `CLASP_REVERT_DENIAL_HANDOFF=1` restores the pre-6b world, where a
  // denial died with the run: nothing is written, and the caller's ledger row reports
  // `skipped: "reverted"` rather than a silent success. It lives HERE, inside the write path, and not
  // at the loop's call site — a switch the checks cannot reach proves nothing, which is the defect
  // §5c already paid for once. With it set, the 6b acceptance checks (a deny becomes a PENDING
  // capsule, the interval decides, a repeat reuses the row) go red, so they are measuring the wiring
  // and not the fixture.
  if (process.env.CLASP_REVERT_DENIAL_HANDOFF === "1") {
    return { id: null, created: false, skipped: "reverted" };
  }
  // Don't spam every deny in a 39-deny spiral — first + every 3rd.
  if (input.denyCount > 1 && input.denyCount % 3 !== 0) {
    return { id: null, created: false, skipped: "dedupe_interval" };
  }
  const draft = draftFinishDenialFailure(input);
  const q = assessCapsuleQuality(draft, { allowScar: true });
  if (!q.ok) {
    return {
      id: null,
      created: false,
      skipped: q.issues
        .filter((i) => i.severity === "error")
        .map((i) => i.message)
        .join("; "),
    };
  }
  /**
   * Signature IDENTITY, not prefix containment.
   *
   * The first version matched on a 24-character prefix overlap
   * (`c.trigger.includes(cueKey.slice(0,24)) || cueKey.includes(c.trigger.slice(0,24))`), which is
   * unsound in both directions and was measured to be: a pre-existing failure row whose trigger was
   * the single word "finish" swallowed every denial, and two DIFFERENT denial texts that both fall
   * back to the generic cue merged into one capsule — information loss carrying a misleading cue.
   * The module's own cues are constants, so equality is the honest test.
   */
  const cueKey = draft.trigger.trim().toLowerCase();
  const existing =
    cueKey.length < 12
      ? undefined
      : store.all().find(
          (c) => c.kind === "failure" && c.status !== "rejected" && c.trigger.trim().toLowerCase() === cueKey,
        );
  if (existing) {
    const scar = String(existing.experience || "").trim();
    const add = String(draft.experience || "").trim();
    let updatedId = existing.id;
    if (add && !scar.includes(add)) {
      /**
       * `appendScar`, NOT `upsert`.
       *
       * `upsert` merges through `mergeCapsules`/`preserveBoth`, which concatenates BOTH sides of
       * every layer field — and the incoming `experience` already CONTAINS the existing text, so each
       * recurrence re-appended what was there: MEASURED, a 39-deny spiral left one row whose
       * `experience` was 2,328,431 characters holding 16,383 copies of the denial. `appendScar` adds
       * one line, and on an APPROVED row it creates a pending revision instead of editing what a
       * human approved — the same guarantee the pending-until-approved rule exists to give. That is
       * why this no longer touches an approved row's text in place, and why `uses` is left alone:
       * `upsert` silently discarded the old `+1` anyway (mergeCapsules never copies `uses`), and the
       * scar line is the honest record of a recurrence.
       */
      const scarred = store.appendScar(existing.id, add);
      if (scarred) updatedId = scarred.id;
    }
    return { id: updatedId, created: false };
  }
  const id = store.upsert(draft);
  return { id, created: true };
}

// Reconstruction contract + R0–R5 probes (paper §17).
// Probe failure names the band to repair (B0/B1/B2/E), not "add more context".

import type { Band } from "./bands";
import type { Capsule, CapsuleKind } from "./capsule";
import { isLocalFileLocator } from "./exact";
import { b2HasStructuredPayload, isCorruptEnactText } from "./schemas";

export type ReceiverClass = "self" | "peer_agent" | "human" | "formal_tool";
export type TaskFamily =
  | "execute"
  | "retell"
  | "teach"
  | "audit"
  | "decide"
  | "compose";
export type RiskClass = "low" | "medium" | "high" | "irreversible";
export type ProbeGrade = "R0" | "R1" | "R2" | "R3" | "R4" | "R5";

export interface ReconstructionContract {
  /** Who must reconstruct from the served bands. */
  receiver: ReceiverClass;
  /** What task families this capsule promises to support. */
  taskFamilies: TaskFamily[];
  /** Promised grades — R0 activation … R5 transfer. */
  promisedGrades: ProbeGrade[];
  risk: RiskClass;
  /** Optional note for humans. */
  note?: string;
}

export interface ProbeIssue {
  code: string;
  message: string;
  severity: "error" | "warn";
  /** Band to repair when the probe fails. */
  band: Band;
  grade: ProbeGrade;
}

export interface ProbeReport {
  ok: boolean;
  issues: ProbeIssue[];
  gradesPassed: ProbeGrade[];
}

const ALL_GRADES: ProbeGrade[] = ["R0", "R1", "R2", "R3", "R4", "R5"];

const DEFAULT_CONTRACT: ReconstructionContract = {
  receiver: "peer_agent",
  taskFamilies: ["execute", "decide"],
  promisedGrades: ["R0", "R1", "R2"],
  risk: "low",
};

export function defaultContractForKind(kind: CapsuleKind): ReconstructionContract {
  if (kind === "skill") {
    return {
      receiver: "peer_agent",
      taskFamilies: ["execute", "teach"],
      promisedGrades: ["R0", "R1", "R2", "R3"],
      risk: "medium",
    };
  }
  if (kind === "failure") {
    return {
      receiver: "self",
      taskFamilies: ["decide", "compose"],
      promisedGrades: ["R0", "R1"],
      risk: "medium",
    };
  }
  if (kind === "concept") {
    return {
      receiver: "peer_agent",
      taskFamilies: ["retell", "decide"],
      promisedGrades: ["R0", "R1", "R2"],
      risk: "low",
    };
  }
  return { ...DEFAULT_CONTRACT };
}

/**
 * Enrich default contract: R4 when Exact atoms present; R5 only if explicitly set
 * on the incoming raw contract (never auto-add R5).
 */
export function enrichContractForCapsule(
  contract: ReconstructionContract,
  capsule: Pick<Capsule, "exactAtoms" | "kind">,
): ReconstructionContract {
  const grades = [...contract.promisedGrades];
  if ((capsule.exactAtoms?.length ?? 0) > 0 && !grades.includes("R4")) {
    grades.push("R4");
  }
  return { ...contract, promisedGrades: grades };
}

export function normalizeContract(
  raw: unknown,
  kind: CapsuleKind,
): ReconstructionContract {
  const base = defaultContractForKind(kind);
  if (!raw || typeof raw !== "object") return base;
  const o = raw as Record<string, unknown>;
  const receiver = (["self", "peer_agent", "human", "formal_tool"] as const).includes(
    o.receiver as ReceiverClass,
  )
    ? (o.receiver as ReceiverClass)
    : base.receiver;
  const risk = (["low", "medium", "high", "irreversible"] as const).includes(
    o.risk as RiskClass,
  )
    ? (o.risk as RiskClass)
    : base.risk;
  const taskFamilies = Array.isArray(o.taskFamilies)
    ? (o.taskFamilies.map(String).filter(Boolean) as TaskFamily[])
    : base.taskFamilies;
  const promisedGrades = Array.isArray(o.promisedGrades)
    ? (o.promisedGrades
        .map(String)
        .filter((g): g is ProbeGrade => ALL_GRADES.includes(g as ProbeGrade)) as ProbeGrade[])
    : base.promisedGrades;
  return {
    receiver,
    taskFamilies: taskFamilies.length ? taskFamilies : base.taskFamilies,
    promisedGrades: promisedGrades.length ? promisedGrades : base.promisedGrades,
    risk,
    note: typeof o.note === "string" ? o.note : undefined,
  };
}

/**
 * Deterministic R0–R5 probes on write/promote.
 * R0 — activation: Cue alone should smell like a situation.
 * R1 — orientation: Grasp should orient action.
 * R2 — execute-or-retell: Enact (skills) or retellable Grasp (concepts).
 * R3 — teach: structured B2 alone enough for a peer to instruct.
 * R4 — audit: Exact/anchors enough to verify claims.
 * R5 — transfer: contract explicitly promises another receiver/taskFamily (structural check).
 */
export function runReconstructionProbes(
  capsule: Pick<
    Capsule,
    | "kind"
    | "title"
    | "trigger"
    | "essence"
    | "procedure"
    | "evidence"
    | "reconstructionContract"
    | "b2"
    | "exactAtoms"
    | "role"
    | "sourceSchema"
  >,
): ProbeReport {
  const baseContract =
    capsule.reconstructionContract ?? defaultContractForKind(capsule.kind);
  const contract = enrichContractForCapsule(baseContract, capsule);
  const issues: ProbeIssue[] = [];
  const gradesPassed: ProbeGrade[] = [];
  const want = new Set(contract.promisedGrades);

  // R0 — activation from Cue
  if (want.has("R0")) {
    const cue = String(capsule.trigger ?? "").trim();
    if (!cue) {
      issues.push({
        code: "R0_cue_empty",
        message: "R0 activation failed — Cue (B0) is missing",
        severity: "error",
        band: "B0",
        grade: "R0",
      });
    } else if (cue.length < 8 || cue.split(/\s+/).length <= 1) {
      issues.push({
        code: "R0_cue_vague",
        message: "R0 activation failed — Cue (B0) is too vague to activate",
        severity: "error",
        band: "B0",
        grade: "R0",
      });
    } else {
      gradesPassed.push("R0");
    }
  }

  // R1 — orientation from Grasp
  if (want.has("R1")) {
    const grasp = String(capsule.essence ?? "").trim();
    const actionable =
      /\b(do|decide|avoid|when|never|always|prefer|use|check|verify|if\b|then\b|must|should|fold|wrap|apply|create|enable|provide|structure|center|place|set|define|build|start)\b/i.test(
        grasp,
      );
    if (!grasp) {
      issues.push({
        code: "R1_grasp_empty",
        message: "R1 orientation failed — Grasp (B1) missing",
        severity: "error",
        band: "B1",
        grade: "R1",
      });
    } else if (grasp.length < 12) {
      issues.push({
        code: "R1_grasp_terse",
        message: "R1 orientation warning — Grasp is terse; semantic reconstruction decides whether it is sufficient",
        severity: "warn",
        band: "B1",
        grade: "R1",
      });
      gradesPassed.push("R1");
    } else if (!actionable && grasp.length > 60) {
      // When Enact (B2) is solid, Grasp may state the invariant without action verbs —
      // orientation lives in the steps. Soften to warn for skill/concept (not empty Grasp).
      issues.push({
        code: "R1_grasp_not_orienting",
        message: "R1 orientation failed — Grasp (B1) does not orient action",
        severity: "warn",
        band: "B1",
        grade: "R1",
      });
    } else {
      gradesPassed.push("R1");
    }
  }

  // R2 — execute (skills need Enact) or retell (concepts/memories need rich Grasp)
  if (want.has("R2")) {
    const enact = String(capsule.procedure ?? "").trim();
    const grasp = String(capsule.essence ?? "").trim();
    if (enact && isCorruptEnactText(enact)) {
      issues.push({
        code: "R2_enact_corrupt",
        message:
          "R2 execute failed — Enact (B2) is corrupt ([object Object]); repair B2 steps",
        severity: "error",
        band: "B2",
        grade: "R2",
      });
    } else if (capsule.kind === "skill") {
      if (!enact) {
        issues.push({
          code: "R2_enact_missing",
          message: "R2 execute failed — Enact (B2) required for skill capsules",
          severity: "error",
          band: "B2",
          grade: "R2",
        });
      } else if (enact.length < 20) {
        issues.push({
          code: "R2_enact_terse",
          message: "R2 execute warning — Enact is terse; a fresh receiver must prove it remains executable",
          severity: "warn",
          band: "B2",
          grade: "R2",
        });
        gradesPassed.push("R2");
      } else {
        gradesPassed.push("R2");
      }
    } else if (contract.taskFamilies.includes("retell") || capsule.kind === "concept") {
      if (grasp.length < 40) {
        issues.push({
          code: "R2_retell_thin",
          message: "R2 retell failed — Grasp (B1) too thin to retell the situation",
          severity: "warn",
          band: "B1",
          grade: "R2",
        });
      } else {
        gradesPassed.push("R2");
      }
    } else if (enact.length >= 20 || grasp.length >= 40) {
      gradesPassed.push("R2");
    } else {
      issues.push({
        code: "R2_execute_or_retell",
        message:
          "R2 failed — need Enact (B2) for execute or richer Grasp (B1) for retell",
        severity: "warn",
        band: enact ? "B1" : "B2",
        grade: "R2",
      });
    }
  }

  // R3 — teach: structured B2 alone enough to instruct
  if (want.has("R3")) {
    const enact = String(capsule.procedure ?? "").trim();
    if (enact && isCorruptEnactText(enact)) {
      issues.push({
        code: "R3_enact_corrupt",
        message: "R3 teach failed — Enact (B2) corrupt; repair steps before promising teach",
        severity: "error",
        band: "B2",
        grade: "R3",
      });
    } else {
      const structured = b2HasStructuredPayload(capsule.b2);
      const teachable =
        structured ||
        (enact.length >= 40 && (/\n/.test(enact) || /^\s*\d+[.)]/.test(enact)));
      if (!teachable) {
        issues.push({
          code: "R3_teach_thin",
          message:
            "R3 teach failed — Enact (B2) must be structured steps/beats so a peer can instruct from it alone",
          severity: "error",
          band: "B2",
          grade: "R3",
        });
      } else {
        gradesPassed.push("R3");
      }
    }
  }

  // R4 — audit: substantive Exact atoms preferred; bare path alone is weak
  if (want.has("R4")) {
    const atoms = capsule.exactAtoms ?? [];
    const exactN = atoms.length;
    const hasSubstantiveExact = atoms.some(
      (a) =>
        a.kind === "formula" ||
        a.kind === "quote" ||
        a.kind === "threshold" ||
        a.kind === "snippet" ||
        a.kind === "citation" ||
        a.kind === "constant" ||
        a.kind === "peer_ref",
    );
    const anchor = String(capsule.evidence ?? "").trim();
    const hasDurableProvenance =
      !!anchor &&
      !isLocalFileLocator(anchor) &&
      (/^(https?:\/\/|\.clasp\/|sha256:)/i.test(anchor) ||
        /\bsha256:[a-f0-9]+/i.test(anchor));
    if (!hasSubstantiveExact && exactN === 0 && !hasDurableProvenance) {
      issues.push({
        code: "R4_audit_missing",
        message:
          "R4 audit failed — need Exact atoms (quote/snippet/formula/…) so the capsule works without reopening the source file",
        severity: "error",
        band: "E",
        grade: "R4",
      });
    } else if (!hasSubstantiveExact && (hasDurableProvenance || isLocalFileLocator(anchor))) {
      issues.push({
        code: "R4_locator_only",
        message:
          "R4 weak — provenance/locator without capsule-specific Exact atoms; local paths do not count (source may be deleted)",
        severity: "warn",
        band: "E",
        grade: "R4",
      });
      gradesPassed.push("R4");
    } else {
      gradesPassed.push("R4");
    }
  }

  // R5 — transfer: explicit multi-receiver or multi-family promise
  if (want.has("R5")) {
    const families = contract.taskFamilies ?? [];
    const transferOk =
      families.length >= 2 ||
      contract.receiver === "human" ||
      contract.receiver === "formal_tool" ||
      (contract.note && /transfer|cross|portab/i.test(contract.note));
    if (!transferOk) {
      issues.push({
        code: "R5_transfer_unproven",
        message:
          "R5 transfer failed — promise ≥2 taskFamilies or human/formal_tool receiver (or note transfer scope)",
        severity: "warn",
        band: "B1",
        grade: "R5",
      });
    } else {
      gradesPassed.push("R5");
    }
  }

  const ok = !issues.some((i) => i.severity === "error");
  return { ok, issues, gradesPassed };
}

/** Prefer deeper serve when contract is high-risk or promises audit (R4).
 *  R3/teach does not auto-escalate — use memory_read(intent) so dose still
 *  controls routine peel depth. */
export function preferredServeIntentForContract(
  contract: ReconstructionContract | undefined,
): "spark" | "perform" | "harden" | "audit" | undefined {
  if (!contract) return undefined;
  if (
    contract.risk === "high" ||
    contract.risk === "irreversible" ||
    contract.promisedGrades.includes("R4") ||
    contract.taskFamilies.includes("audit")
  ) {
    return "audit";
  }
  return undefined;
}

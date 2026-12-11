// Load-time repair for corrupt Enact ([object Object]) — demote so poison cannot serve.

import {
  Capsule,
  normalizeCapsule,
} from "./capsule";
import { flattenB2, isCorruptEnactText, normalizeB2 } from "./schemas";

export interface CorruptRepairReport {
  scanned: number;
  repaired: number;
  demoted: number;
  ids: string[];
}

/**
 * Re-normalize B2, rewrite procedure from coerced steps when possible.
 * Any capsule that still has corrupt Enact is demoted to pending.
 */
export function repairCorruptCapsule(raw: Capsule): {
  capsule: Capsule;
  repaired: boolean;
  demoted: boolean;
} {
  const beforeProc = String(raw.procedure ?? "");
  const beforeCorrupt = isCorruptEnactText(beforeProc);
  const beforeStepsCorrupt = (raw.b2?.steps || []).some((s) =>
    isCorruptEnactText(String(s ?? "")),
  );
  if (!beforeCorrupt && !beforeStepsCorrupt) {
    return { capsule: normalizeCapsule(raw), repaired: false, demoted: false };
  }

  // Re-run normalizeB2 on raw b2 (may still have object-shaped steps on disk JSON
  // that were stringified badly — caller should pass original if available).
  let next = normalizeCapsule({ ...raw });
  const flat = next.b2 ? flattenB2(next.b2) : "";
  if (flat && !isCorruptEnactText(flat)) {
    next = normalizeCapsule({
      ...next,
      procedure: flat,
      status:
        next.status === "approved" && (beforeCorrupt || beforeStepsCorrupt)
          ? "pending"
          : next.status,
    });
    const stillBad = isCorruptEnactText(next.procedure);
    return {
      capsule: next,
      repaired: !stillBad,
      demoted: next.status === "pending" && raw.status === "approved",
    };
  }

  // Unrepaired — keep sentinel procedure, demote approved → pending.
  next = {
    ...next,
    procedure: beforeCorrupt ? beforeProc : next.procedure,
    status: raw.status === "approved" ? "pending" : next.status,
    updatedAt: Date.now(),
  };
  return {
    capsule: next,
    repaired: false,
    demoted: next.status === "pending" && raw.status === "approved",
  };
}

export function repairCorruptCapsules(capsules: Capsule[]): {
  capsules: Capsule[];
  report: CorruptRepairReport;
} {
  const out: Capsule[] = [];
  const ids: string[] = [];
  let repaired = 0;
  let demoted = 0;
  for (const c of capsules) {
    const r = repairCorruptCapsule(c);
    out.push(r.capsule);
    if (r.repaired || r.demoted || isCorruptEnactText(r.capsule.procedure || "")) {
      ids.push(r.capsule.id);
    }
    if (r.repaired) repaired += 1;
    if (r.demoted) demoted += 1;
  }
  return {
    capsules: out,
    report: {
      scanned: capsules.length,
      repaired,
      demoted,
      ids,
    },
  };
}

/** True when store still has corrupt Enact that needs human re-promote. */
export function countCorruptOrDemotedPending(capsules: Capsule[]): number {
  return capsules.filter((c) => {
    if (isCorruptEnactText(c.procedure || "")) return true;
    if ((c.b2?.steps || []).some((s) => isCorruptEnactText(String(s ?? "")))) {
      return true;
    }
    return false;
  }).length;
}

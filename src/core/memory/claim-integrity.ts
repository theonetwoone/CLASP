// CLAIM INTEGRITY — a capsule may not present a verification claim that the user's own live
// steer already contradicted and that remains in its served content.
//
// A pending claim may be contradicted by later feedback in the same run.
// Review that contradiction before promotion.
//
// Approval now refuses that shape: if the run that created the capsule recorded a user steer
// reporting a defect AND the capsule still carries a verification claim AND the capsule has not
// revised that claim after the steer, `memorySetStatus(..., "approved")` returns a clear refusal. The
// steer is the user's own evidence; a model-authored "verified" line cannot outrank it.

import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";

export interface RunSteer {
  text: string;
  /** Milliseconds since epoch; 0 when a legacy steer carried no timestamp. */
  at: number;
}

/** A steer that reports a defect/failure in the delivered artifact or result. */
export function steerReportsDefect(text: string): boolean {
  return /\b(?:does\s+not\s+(?:render|work|show|appear|display)|doesn'?t\s+(?:render|work|show|appear|display)|not\s+(?:working|rendering|visible)|no\s+effect|nothing\s+(?:renders|happens|shows)|failed\s+to\s+(?:render|work)|broken|invisible|still\s+(?:flat|blank|broken|wrong)|effect\s+(?:is\s+)?missing|terrible|useless|wrong)\b/i.test(
    String(text || ""),
  );
}

/** Sentences/fragments that assert a verification or a working/visible result. */
export function verificationClaims(text: string): string[] {
  const raw = String(text || "");
  const claims: string[] = [];
  const seen = new Set<string>();
  for (const sentence of raw.split(/(?<=[.!?])\s+|\n+/)) {
    // A clearly withdrawn or conditional statement is not an assertion of success.
    const affirmative = sentence.replace(/\b(?:(?:not|never|cannot be|could not be|yet to be|must be|should be|if|unless)\s+(?:yet\s+|been\s+)?verified)\b/gi, "");
    if (
      /\b(?:verified(?:\s+(?:render|rendering|in\s+Chromium|working|by\s+render))?|rendered\s+evidence|confirmed\s+working|tested\s+and\s+(?:works|passes)|renders?\s+(?:correctly|clearly|visibly|as\s+expected)|effect\s+(?:is\s+|was\s+)?(?:visible|working)|works\s+in\s+Chromium)\b/i.test(
        affirmative,
      )
    ) {
      const clean = sentence.replace(/\s+/g, " ").trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        claims.push(clean);
      }
    }
  }
  return claims;
}

/** Read the exact live steers the run recorded (`.clasp/runs/<id>/steers.json`). */
export function readRunSteers(root: string, runId: string): RunSteer[] {
  try {
    if (!runKey(runId)) return [];
    const file = path.join(root, ".clasp", "runs", runId, "steers.json");
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => {
        if (typeof item === "string") return { text: item, at: 0 };
        const entry = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
        const at = typeof entry.at === "number" ? entry.at : Date.parse(String(entry.at || ""));
        return { text: String(entry.text || ""), at: Number.isFinite(at) && Math.abs(at) <= 8640000000000000 ? at : 0 };
      })
      .filter((steer) => !!steer.text.trim());
  } catch {
    return [];
  }
}

/** Defect-reporting steers recorded after the capsule's last write. */
export function unresolvedDefectSteers(
  root: string,
  runId: string,
  capsule: { createdAt: number; updatedAt?: number },
): RunSteer[] {
  const lastWrite = Math.max(Number(capsule.updatedAt || 0), Number(capsule.createdAt || 0));
  return readRunSteers(root, runId).filter(
    (steer) => steerReportsDefect(steer.text) && steer.at > lastWrite,
  );
}

/**
 * Find the run that wrote this capsule (for capsules created before origin tracking existed).
 * The run ledger's memory_write/evidence rows name the capsule id; only a run whose ledger names
 * it AND which recorded steers is useful, so callers get an exact, local answer, never a guess
 * from a different project.
 */
export function findCapsuleOriginRun(root: string, capsuleId: string): string | undefined {
  const id = String(capsuleId || "").trim();
  if (!id) return undefined;
  const runsDir = path.join(root, ".clasp", "runs");
  let names: string[] = [];
  try {
    names = fs.readdirSync(runsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("run_"))
      .map((entry) => entry.name);
  } catch {
    return undefined;
  }
  for (const name of names) {
    try {
      const dir = path.join(runsDir, name);
      // Most runs have no user corrections. Skip them before reading a multi-MB ledger.
      if (!fs.existsSync(path.join(dir, "steers.json"))) continue;
      const ledger = path.join(dir, "ledger.jsonl");
      if (!fs.existsSync(ledger)) continue;
      for (const line of fs.readFileSync(ledger, "utf8").split(/\r?\n/)) {
        if (!line.includes(id)) continue;
        try {
          const event = JSON.parse(line);
          const data = event.data;
          if (event.kind !== "evidence.recorded" || data?.tool !== "memory_write" || data.ok === false) continue;
          const written = String(data.detail || "").match(/\bstored pending (?:global |project )?capsule ([\w-]+)/i);
          if (written?.[1] === id || data.id === id) return name;
        } catch { /* an interrupted row cannot prove origin */ }
      }
    } catch {
      /* unreadable run — not this capsule's origin */
    }
  }
  return undefined;
}

export interface CapsuleClaimConflict {
  ok: boolean;
  error?: string;
  qualityIssues?: string[];
  steer?: string;
  claim?: string;
  runId?: string;
  at?: string;
}

/** The identity and first assertion time of a verification claim, never a proof.
 * No raw steer, local file path or model-controlled timestamp is copied to memory. */
export interface ClaimOrigin {
  hash: string;
  at: number;
  runId?: string;
}

type Reviewable = {
  id: string;
  createdAt: number;
  updatedAt?: number;
  evidence?: string;
  exemplars?: string;
  procedure?: string;
  essence?: string;
  experience?: string;
  claimOrigins?: ClaimOrigin[];
};

const runKey = (id?: unknown) => typeof id === "string" && /^run_[\w-]{1,128}$/.test(id) ? id : undefined;

// Keep fields independent. Changing a title, an adjacent sentence or a status
// must not clear a contradictory steer about a surviving assertion.
function claimsByHash(capsule: Reviewable): Map<string, string> {
  const out = new Map<string,string>();
  for (const field of [capsule.evidence, capsule.exemplars, capsule.procedure, capsule.essence, capsule.experience]) {
    if (!field) continue;
    for (const sentence of verificationClaims(field)) {
      const canonical = sentence.normalize("NFKC").toLowerCase().replace(/[\p{P}\s]+/gu, " ").trim();
      out.set(createHash("sha256").update(canonical).digest("hex"), sentence);
    }
  }
  return out;
}

export function normalizeClaimOrigins(raw: unknown): ClaimOrigin[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const origins: ClaimOrigin[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object" || typeof row.hash !== "string" ||
        !/^[a-f0-9]{64}$/.test(row.hash) || !Number.isSafeInteger(row.at) || row.at <= 0 ||
        row.at > 8640000000000000) continue;
    origins.push({ hash: row.hash, at: row.at, runId: runKey(row.runId) });
  }
  return origins.length ? origins : undefined;
}

/** Preserve a claim's own timestamp across edits and approved-to-pending revisions.
 * On older records the original write is the only known lower bound. */
export function stampClaimOrigins(
  target: Reviewable, runId?: string, previous?: Reviewable, at = target.createdAt,
): void {
  const current = claimsByHash(target);
  if (!current.size) {
    delete target.claimOrigins;
    return;
  }
  const old = previous ? claimsByHash(previous) : undefined;
  const known = new Map(previous?.claimOrigins?.map(origin => [origin.hash, origin]));
  target.claimOrigins = [...current.keys()].map(hash => {
    if (previous && old?.has(hash)) return known.get(hash) || { hash, at: previous.createdAt };
    return { hash, at, runId: runKey(runId) };
  });
}

/** Approval requires the surviving assertion to postdate a contradictory steer.
 * Replacing a claim still needs the ordinary reconstruction and approval process. */
export function assessCapsuleApprovalClaims(
  root: string, capsule: Reviewable, originRunId?: string,
): CapsuleClaimConflict {
  const byHash = claimsByHash(capsule);
  if (!byHash.size) return { ok: true };
  const known = new Map(capsule.claimOrigins?.map(origin => [origin.hash, origin]));
  let legacyRun: string | null | undefined;
  const defects = new Map<string, RunSteer[]>();
  for (const [hash, claim] of byHash) {
    const origin = known.get(hash);
    let runId = runKey(originRunId) || runKey(origin?.runId);
    if (!runId) {
      if (legacyRun === undefined) legacyRun = findCapsuleOriginRun(root, capsule.id) || null;
      runId = legacyRun || undefined;
    }
    if (!runId) continue;
    if (!defects.has(runId)) {
      defects.set(runId, readRunSteers(root, runId).filter(s => steerReportsDefect(s.text)));
    }
    const assertedAt = origin?.at || capsule.createdAt;
    const steer = defects.get(runId)!.filter(entry => entry.at > assertedAt).at(-1);
    if (!steer) continue;
    return {
      ok: false, runId, steer: steer.text, claim,
      at: steer.at ? new Date(steer.at).toISOString() : "",
      error:
        "Capsule approval blocked. A later user correction contradicted a surviving verification claim. " +
        "The user said \"" + steer.text.slice(0, 300) + "\". The capsule claims \"" + claim.slice(0, 220) + "\". " +
        "Withdraw the claim or correct it using new evidence, then request approval again.",
      qualityIssues: [
        "claim_conflicts_with_user_steer: a surviving verification claim predates the user's defect report",
      ],
    };
  }
  return { ok: true };
}

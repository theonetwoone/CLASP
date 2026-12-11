// Near-duplicate detection + quality merge for research capsules.
// Similar peels compete at serve time — user must choose merge / replace / keep both.

import { overlapFraction, tokenize } from "../memory/capsule";
import type { ResearchCapsuleRow } from "./hologram";

/** Cue/title overlap at or above this → prompt the human. */
export const RESEARCH_SIMILARITY_THRESHOLD = 0.55;

export interface ResearchSimilarityHit {
  capsule: ResearchCapsuleRow;
  score: number;
  why: string;
}

export function researchCapsuleText(c: {
  title?: string;
  cue?: string;
  grasp?: string;
  question?: string;
}): string {
  return [c.title, c.cue, c.grasp, c.question].filter(Boolean).join(" ");
}

/** Score how similar two research capsules are (0–1). */
export function scoreResearchCapsuleSimilarity(
  a: { title?: string; cue?: string; grasp?: string; question?: string; anchor?: string },
  b: { title?: string; cue?: string; grasp?: string; question?: string; anchor?: string },
): { score: number; why: string } {
  const aTitle = String(a.title || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  const bTitle = String(b.title || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  if (aTitle.length >= 8 && aTitle === bTitle) {
    return { score: 1, why: "identical title" };
  }

  const aAnchor = String(a.anchor || "")
    .trim()
    .toLowerCase()
    .replace(/\/$/, "");
  const bAnchor = String(b.anchor || "")
    .trim()
    .toLowerCase()
    .replace(/\/$/, "");
  if (aAnchor && bAnchor && aAnchor === bAnchor && /^https?:\/\//i.test(aAnchor)) {
    return { score: 0.92, why: "same source URL" };
  }

  const aText = researchCapsuleText(a);
  const bText = researchCapsuleText(b);
  const aTerms = tokenize(aText);
  const bTerms = tokenize(bText);
  if (!aTerms.length || !bTerms.length) return { score: 0, why: "" };

  // Bidirectional overlap — short cards must not lose to long enact padding.
  const ab = overlapFraction(aTerms, bText);
  const ba = overlapFraction(bTerms, aText);
  const bodyScore = Math.max(ab, ba, (ab + ba) / 2);

  const titleA = tokenize(aTitle);
  const titleB = tokenize(bTitle);
  let titleJaccard = 0;
  if (titleA.length && titleB.length) {
    const setB = new Set(titleB);
    const inter = titleA.filter((t) => setB.has(t)).length;
    const union = new Set([...titleA, ...titleB]).size;
    titleJaccard = union ? inter / union : 0;
  }
  const titleCue =
    (overlapFraction(titleA, String(b.cue || "")) +
      overlapFraction(titleB, String(a.cue || ""))) /
    2;

  const score = Math.max(bodyScore, titleJaccard, (titleJaccard + bodyScore) / 2, titleCue);
  const why =
    score >= RESEARCH_SIMILARITY_THRESHOLD
      ? titleJaccard >= 0.4
        ? `related titles (${(titleJaccard * 100).toFixed(0)}% token overlap)`
        : `overlap ${(score * 100).toFixed(0)}% on title/cue/grasp`
      : "";
  return { score, why };
}

/** Find approved/pending capsules similar to the candidate (excludes self id). */
export function findSimilarResearchCapsules(
  candidate: {
    id?: string;
    title?: string;
    cue?: string;
    grasp?: string;
    question?: string;
    anchor?: string;
  },
  pool: ResearchCapsuleRow[],
  opts?: { threshold?: number; limit?: number },
): ResearchSimilarityHit[] {
  const threshold = opts?.threshold ?? RESEARCH_SIMILARITY_THRESHOLD;
  const limit = Math.max(1, Math.min(8, opts?.limit ?? 3));
  const selfId = String(candidate.id || "");
  const hits: ResearchSimilarityHit[] = [];
  for (const other of pool) {
    if (other.id === selfId) continue;
    if (other.status === "rejected") continue;
    const { score, why } = scoreResearchCapsuleSimilarity(candidate, other);
    if (score < threshold) continue;
    hits.push({ capsule: other, score, why: why || "similar technique card" });
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, limit);
}

function preserveBoth(a: string, b: string): string {
  const aa = String(a || "").trim();
  const bb = String(b || "").trim();
  if (!aa) return bb;
  if (!bb) return aa;
  const key = (value: string) => value.toLowerCase().replace(/\s+/g, " ");
  return key(aa) === key(bb) ? aa : `${aa}\n${bb}`;
}

function mergeUniqueLines(a: string, b: string): string {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const raw of `${a}\n${b}`.split(/\n+/)) {
    const line = raw.trim();
    if (!line) continue;
    const key = line.toLowerCase().replace(/\s+/g, " ");
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(line);
  }
  return lines.join("\n");
}

/**
 * Loss-preserving merge after explicit review. Mechanics cannot infer the
 * strongest cue/grasp or source merely from character length.
 * Result keeps `into.id` and bumps updatedAt.
 */
export function mergeResearchCapsuleRows(
  into: ResearchCapsuleRow,
  incoming: ResearchCapsuleRow,
): ResearchCapsuleRow {
  const now = Date.now();
  const intoAnchor = String(into.anchor || "").trim();
  const inAnchor = String(incoming.anchor || "").trim();
  const alternateAnchors = [intoAnchor, inAnchor]
    .filter(Boolean)
    .filter((value, index, all) => all.indexOf(value) === index);
  return {
    ...into,
    title: into.title || incoming.title,
    cue: preserveBoth(into.cue, incoming.cue),
    grasp: preserveBoth(into.grasp, incoming.grasp),
    enact: mergeUniqueLines(into.enact, incoming.enact),
    exactAtoms: [
      ...new Set([
        ...(into.exactAtoms || []),
        ...(incoming.exactAtoms || []),
        ...alternateAnchors.slice(1).map((value) => `citation · ${value}`),
      ]),
    ],
    scar: mergeUniqueLines(into.scar, incoming.scar),
    anchor: intoAnchor || inAnchor,
    sourceId: into.sourceId || incoming.sourceId,
    question: preserveBoth(into.question, incoming.question),
    confidence: Math.max(into.confidence || 0, incoming.confidence || 0, 0.6),
    uses: Math.max(into.uses || 0, incoming.uses || 0),
    wins: Math.max(into.wins || 0, incoming.wins || 0),
    negativeOutcomes: Math.max(
      into.negativeOutcomes || 0,
      incoming.negativeOutcomes || 0,
    ),
    status: "approved",
    updatedAt: now,
  };
}

export function formatSimilarityPrompt(
  incoming: ResearchCapsuleRow,
  hits: ResearchSimilarityHit[],
): string {
  const top = hits[0];
  if (!top) return "";
  const others =
    hits.length > 1
      ? `\nAlso similar: ${hits
          .slice(1)
          .map((h) => `${h.capsule.title} (${(h.score * 100).toFixed(0)}%)`)
          .join("; ")}`
      : "";
  return (
    `New research capsule is similar to an existing one (${top.why}).\n\n` +
    `EXISTING (${top.capsule.status}): ${top.capsule.title}\n` +
    `  id: ${top.capsule.id}\n` +
    `  cue: ${top.capsule.cue.slice(0, 160)}\n\n` +
    `NEW (pending approve): ${incoming.title}\n` +
    `  id: ${incoming.id}\n` +
    `  cue: ${incoming.cue.slice(0, 160)}\n` +
    others +
    `\n\nKeeping near-duplicate peels can confuse serve ranking and dilute craft.\n` +
    `Choose: MERGE (quality union into the old card), REPLACE (reject old, keep new), ` +
    `or KEEP BOTH (you accept the risk).`
  );
}

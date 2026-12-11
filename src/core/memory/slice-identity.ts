// Slice identity + near-dup helpers for ingest propose/write.
// Format-agnostic: sourceRef can be page, section, timecode, URL fragment, chunk id.

import { Capsule, overlapFraction, tokenize } from "./capsule";
import { normalizeExactAtoms } from "./exact";

export const MEMORY_SIMILARITY_THRESHOLD = 0.55;

/** True when a depth/micro card declares which resource slice it owns. */
export function hasSliceIdentity(k: {
  role?: string;
  sliceIdentity?: string;
  coversFamilies?: string[];
  evidence?: string;
  decisionNotes?: string;
  exactAtoms?: unknown;
}): boolean {
  const role = String(k.role || "");
  if (role === "spine") return true;
  if (Array.isArray(k.coversFamilies) && k.coversFamilies.length > 0) return true;
  const slice = String(k.sliceIdentity || "").trim();
  if (slice.length >= 12) return true;
  const notes = String(k.decisionNotes || "").trim();
  if (
    notes.length >= 12 &&
    /\b(owns?|capability|page|§|section|timecode|chunk|sourceRef|p\.\s*\d)/i.test(notes)
  ) {
    return true;
  }
  const ev = String(k.evidence || "").trim();
  if (
    ev.length >= 8 &&
    (/^https?:\/\//i.test(ev) ||
      /\b(p\.?\s*\d|§|section|timecode|chunk|#\w)/i.test(ev))
  ) {
    return true;
  }
  const atoms = normalizeExactAtoms(k.exactAtoms);
  if (
    atoms.some(
      (a) =>
        a.kind === "citation" ||
        a.kind === "source_anchor" ||
        !!(a.sourceRef && String(a.sourceRef).trim()),
    )
  ) {
    return true;
  }
  return false;
}

export function sliceIdentityFailureMessage(title: string): string {
  return (
    `${title}: depth card needs slice identity — set coversFamilies and/or sliceIdentity ` +
    `("sourceRef · owns capability: …") and/or Exact citation/sourceRef. ` +
    `Name which part of the resource is this ability, not a topic blurb about the whole source.`
  );
}

/** When capability inventory exists, depth cards should claim coversFamilies. */
export function missingCoversFamiliesMessage(
  title: string,
  inventory: string[],
): string {
  const sample = inventory.slice(0, 6).join("; ");
  return (
    `${title}: set coversFamilies to one or more inventory entries` +
    (sample ? ` (e.g. ${sample})` : "") +
    `. Each depth card must claim which capabilityFamilies entry it covers.`
  );
}

export function scoreMemoryCapsuleSimilarity(
  a: {
    title?: string;
    trigger?: string;
    essence?: string;
    evidence?: string;
    procedure?: string;
  },
  b: {
    title?: string;
    trigger?: string;
    essence?: string;
    evidence?: string;
    procedure?: string;
  },
): number {
  const aTitle = String(a.title || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  const bTitle = String(b.title || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  if (aTitle.length >= 8 && aTitle === bTitle) return 1;

  const aEv = extractHttpUrl(a.evidence);
  const bEv = extractHttpUrl(b.evidence);
  if (aEv && bEv && aEv === bEv) return 0.92;
  // Same host + overlapping path tokens (e.g. codepen twin vs github mirror of same effect)
  if (aEv && bEv) {
    try {
      const au = new URL(aEv);
      const bu = new URL(bEv);
      if (au.hostname.replace(/^www\./, "") === bu.hostname.replace(/^www\./, "")) {
        const ap = tokenize(au.pathname);
        const bp = tokenize(bu.pathname);
        if (ap.length && bp.length) {
          const setB = new Set(bp);
          const inter = ap.filter((t) => setB.has(t)).length;
          if (inter >= 1) return Math.max(0.72, inter / Math.max(ap.length, bp.length));
        }
      }
    } catch {
      /* ignore */
    }
  }

  const aText = [a.title, a.trigger, a.essence, a.procedure].filter(Boolean).join(" ");
  const bText = [b.title, b.trigger, b.essence, b.procedure].filter(Boolean).join(" ");
  const aTerms = tokenize(aText);
  const bTerms = tokenize(bText);
  if (!aTerms.length || !bTerms.length) return 0;
  const ab = overlapFraction(aTerms, bText);
  const ba = overlapFraction(bTerms, aText);
  const body = Math.max(ab, ba, (ab + ba) / 2);

  const titleA = tokenize(aTitle);
  const titleB = tokenize(bTitle);
  let titleJ = 0;
  if (titleA.length && titleB.length) {
    const setB = new Set(titleB);
    const inter = titleA.filter((t) => setB.has(t)).length;
    const union = new Set([...titleA, ...titleB]).size;
    titleJ = union ? inter / union : 0;
  }
  // Soft stem: filter/filters, technique/techniques already collapsed by tokenize if stemmed;
  // boost when ≥3 shared contentful title tokens (liquid+glass+svg class twins).
  const titleBoost = titleA.filter((t) => titleB.includes(t) && t.length >= 4).length >= 3 ? 0.12 : 0;
  return Math.min(1, Math.max(body, titleJ, (body + titleJ) / 2) + titleBoost);
}

function extractHttpUrl(evidence?: string): string {
  const e = String(evidence || "").trim();
  if (!e) return "";
  const m = e.match(/https?:\/\/[^\s·|,;]+/i);
  if (!m) return "";
  return m[0]!.replace(/\/$/, "").toLowerCase();
}

export function findSimilarMemoryCapsule<
  T extends {
    id?: string;
    title?: string;
    trigger?: string;
    essence?: string;
    evidence?: string;
    procedure?: string;
  },
>(
  candidate: {
    id?: string;
    title?: string;
    trigger?: string;
    essence?: string;
    evidence?: string;
    procedure?: string;
  },
  pool: T[],
  opts?: { threshold?: number },
): { other: T; score: number } | null {
  const threshold = opts?.threshold ?? MEMORY_SIMILARITY_THRESHOLD;
  const selfId = String(candidate.id || "");
  let best: { other: T; score: number } | null = null;
  for (const other of pool) {
    if (other.id && other.id === selfId) continue;
    // Mirrored research ids: mem_<researchId> vs researchId
    if (selfId && other.id) {
      const a = selfId.toLowerCase();
      const b = String(other.id).toLowerCase();
      if (a === `mem_${b}` || b === `mem_${a}`) continue;
    }
    const score = scoreMemoryCapsuleSimilarity(candidate, other);
    if (score < threshold) continue;
    if (!best || score > best.score) best = { other, score };
  }
  return best;
}

/** Quality-union fields for near-dup memory cards (keeps into.id). */
export function mergeMemoryCapsuleFields(
  into: Capsule,
  incoming: Partial<Capsule> & {
    title: string;
    trigger: string;
    essence: string;
  },
): Capsule {
  const preserveBoth = (a: string, b: string) => {
    const aa = String(a || "").trim();
    const bb = String(b || "").trim();
    if (!aa) return bb;
    if (!bb) return aa;
    const key = (value: string) => value.toLowerCase().replace(/\s+/g, " ");
    return key(aa) === key(bb) ? aa : `${aa}\n${bb}`;
  };
  const mergeLines = (a: string, b: string) => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of `${a}\n${b}`.split(/\n+/)) {
      const line = raw.trim();
      if (!line) continue;
      const key = line.toLowerCase().replace(/\s+/g, " ");
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(line);
    }
    return out.join("\n");
  };
  return {
    ...into,
    // Keep the stable reviewed title; alternate wording remains in the
    // reconstructive bands instead of winning merely because it is longer.
    title: into.title || incoming.title,
    trigger: preserveBoth(into.trigger, incoming.trigger),
    essence: preserveBoth(into.essence, incoming.essence),
    procedure: mergeLines(into.procedure || "", incoming.procedure || ""),
    experience: mergeLines(into.experience || "", incoming.experience || ""),
    evidence: mergeLines(into.evidence || "", incoming.evidence || ""),
    exactAtoms: [...(into.exactAtoms || []), ...((incoming.exactAtoms as Capsule["exactAtoms"]) || [])]
      .filter((atom, index, all) => all.findIndex((candidate) => JSON.stringify(candidate) === JSON.stringify(atom)) === index),
    relatedIds: [
      ...new Set([...(into.relatedIds || []), ...(incoming.relatedIds || [])]),
    ],
    reconstructionReceipt: incoming.reconstructionReceipt || into.reconstructionReceipt,
    updatedAt: Date.now(),
  };
}

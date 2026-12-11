// Cross-source capability coalescing.
//
// The second brain fragments when the same capability arrives from a second
// source: the promotion path writes by id, deliberately does not guess relations
// from similarity, and `linkCoalitionGraph` only connects depth→spine inside one
// proposal. So a capability taught by a book and later by a course became two
// unconnected siblings, and neither the serve planner nor the model ever saw that
// they describe one thing.
//
// This module materialises only what is *declared and identical*: a capability key
// the card itself wrote down (`coversFamilies`, or the `owns capability: …` clause
// of its `sliceIdentity`). Equality of a declared identifier is mechanical
// evidence, so an edge is allowed. Overlap, near-miss wording, shared vocabulary
// and embedding distance are NOT evidence — they produce a report line telling the
// model to decide, never an edge.
//
// What coalescing never does: merge band bodies, overwrite a card, supersede or
// reject anything. It adds reversible graph edges and reports them.

import type { Capsule } from "./capsule";
import { resolveGraph } from "./coalition";

/** Identity fields a card may declare. */
export interface DeclaredIdentityCard {
  id?: string;
  title?: string;
  role?: string;
  coversFamilies?: string[];
  sliceIdentity?: string;
  sourceSchema?: string;
  sourceHash?: string;
  evidence?: string;
  graph?: Capsule["graph"];
  relatedIds?: string[];
}

export type CoalesceRelation = "same-capability" | "family-head" | "same-source";

export interface CoalesceMatch {
  id: string;
  title: string;
  relation: CoalesceRelation;
  /** Declared capability keys that are identical on both cards. */
  sharedKeys: string[];
  /** Domain/origin label of the other card, for the report. */
  origin: string;
  /** True when this match is a spine that should own the new card as micro child. */
  familyHead: boolean;
}

export interface CoalesceReport {
  /** Normalized keys the card declared. */
  keys: string[];
  matches: CoalesceMatch[];
  linksAdded: number;
  /** What the caller should do next, stated mechanically. */
  action: "new-capability" | "relate" | "family" | "undeclared";
  note: string;
}

/**
 * Capability keys are compared as normalized identifiers, never as prose
 * similarity: case, punctuation, spacing and accents are not meaning here.
 */
export function normalizeCapabilityKey(value: string): string {
  return String(value || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

const OWNS_CAPABILITY = /owns\s+capability\s*:\s*([^·|;]+)/gi;

/** Every capability key the card itself declared. */
export function declaredCapabilityKeys(card: DeclaredIdentityCard): string[] {
  const keys: string[] = [];
  for (const family of card.coversFamilies ?? []) {
    const key = normalizeCapabilityKey(family);
    if (key) keys.push(key);
  }
  const slice = String(card.sliceIdentity || "");
  for (const match of slice.matchAll(OWNS_CAPABILITY)) {
    const key = normalizeCapabilityKey(match[1]);
    if (key) keys.push(key);
  }
  return [...new Set(keys)];
}

export function capabilityOrigin(card: DeclaredIdentityCard): string {
  const schema = String(card.sourceSchema || "").trim();
  const hash = String(card.sourceHash || "").trim();
  const evidence = String(card.evidence || "").trim();
  const label = schema || evidence || hash.slice(0, 12) || "unlabelled";
  return hash && schema ? `${label}@${hash.slice(0, 8)}` : label;
}

export interface CoalesceOptions {
  /** Max reported matches per card (the report is a prompt surface, so it is bounded). */
  limit?: number;
  /** Materialise reversible edges for identical declared keys. Default true. */
  link?: boolean;
}

/**
 * Find existing cards that declare the same capability key, and (unless disabled)
 * materialise the reversible edge for each: `related` both ways, or
 * macroParent/microChildren when the other card is a family spine.
 */
export function coalesceCapabilities(
  created: DeclaredIdentityCard[],
  existing: Capsule[],
  options?: CoalesceOptions,
): { reports: Array<{ title: string; report: CoalesceReport }>; changed: Capsule[] } {
  const limit = Math.max(1, options?.limit ?? 3);
  const link = options?.link !== false;
  const byId = new Map(existing.map((capsule) => [capsule.id, capsule]));
  const changed = new Map<string, Capsule>();
  const reports: Array<{ title: string; report: CoalesceReport }> = [];

  for (const card of created) {
    const keys = declaredCapabilityKeys(card);
    const matches: CoalesceMatch[] = [];
    if (!keys.length) {
      reports.push({
        title: String(card.title || card.id || "card"),
        report: {
          keys,
          matches,
          linksAdded: 0,
          action: "undeclared",
          note:
            "card declares no capability identity, so nothing can be coalesced mechanically — " +
            "set coversFamilies or sliceIdentity (\"sourceRef · owns capability: …\") to let later sources join it",
        },
      });
      continue;
    }
    for (const other of existing) {
      if (other.id === card.id) continue;
      const otherKeys = declaredCapabilityKeys(other);
      const shared = keys.filter((key) => otherKeys.includes(key));
      if (!shared.length) continue;
      const sameSource =
        !!card.sourceHash && !!other.sourceHash && String(card.sourceHash) === String(other.sourceHash);
      const familyHead = other.role === "spine";
      matches.push({
        id: other.id,
        title: other.title,
        relation: sameSource ? "same-source" : familyHead ? "family-head" : "same-capability",
        sharedKeys: shared,
        origin: capabilityOrigin(other),
        familyHead,
      });
    }
    let linksAdded = 0;
    if (link && card.id && byId.has(String(card.id))) {
      const self = byId.get(String(card.id))!;
      for (const match of matches) {
        const other = byId.get(match.id);
        if (!other) continue;
        linksAdded += linkPair(self, other, match.familyHead);
      }
    }
    const ranked = matches
      .sort((a, b) => b.sharedKeys.length - a.sharedKeys.length)
      .slice(0, limit);
    const action: CoalesceReport["action"] = matches.length
      ? matches.some((match) => match.familyHead)
        ? "family"
        : "relate"
      : "new-capability";
    const note = matches.length
      ? `declared capability identity already exists (${matches
          .slice(0, limit)
          .map((match) => `${match.id} "${match.title}" [${match.relation}]`)
          .join("; ")}) — ${linksAdded ? "edges materialised on the declared identity" : "relate it explicitly if the two cards are the same capability"}; band bodies were left untouched`
      : "no existing card declares this capability identity — this is a new capability, not a duplicate";
    reports.push({
      title: String(card.title || card.id || "card"),
      report: { keys, matches: ranked, linksAdded, action, note },
    });
    if (card.id && byId.has(String(card.id))) changed.set(String(card.id), byId.get(String(card.id))!);
    for (const match of matches) changed.set(match.id, byId.get(match.id)!);
  }
  return { reports, changed: [...changed.values()] };
}

/** Add the reversible edge in both directions; returns how many edges were added. */
function linkPair(child: Capsule, other: Capsule, familyHead: boolean): number {
  let added = 0;
  if (familyHead) {
    if (child.graph?.macroParent !== other.id) {
      child.graph = { ...(child.graph ?? {}), macroParent: other.id };
      added += 1;
    }
    if (!(child.relatedIds || []).includes(other.id)) {
      child.relatedIds = [...new Set([...(child.relatedIds || []), other.id])];
      added += 1;
    }
    if (!(other.graph?.microChildren || []).includes(child.id)) {
      other.graph = {
        ...(other.graph ?? {}),
        microChildren: [...new Set([...(other.graph?.microChildren || []), child.id])],
      };
      added += 1;
    }
    if (!(other.relatedIds || []).includes(child.id)) {
      other.relatedIds = [...new Set([...(other.relatedIds || []), child.id])];
      added += 1;
    }
    return added;
  }
  for (const [from, to] of [[child, other], [other, child]] as Array<[Capsule, Capsule]>) {
    if ((resolveGraph(from).related ?? []).includes(to.id)) continue;
    from.graph = { ...(from.graph ?? {}), related: [...new Set([...(from.graph?.related || []), to.id])] };
    from.relatedIds = [...new Set([...(from.relatedIds || []), to.id])];
    added += 1;
  }
  return added;
}

/** One-line report for a tool result. */
export function formatCoalesceReport(title: string, report: CoalesceReport): string {
  return `${title}: ${report.note}`;
}

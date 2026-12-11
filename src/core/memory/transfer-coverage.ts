// Cross-domain transfer coverage.
//
// The reconstruction lane already runs probes and the receipt schema already
// accepts `kind: "transfer"` — but nothing required one, so a capsule linked across
// domains could be approved with "usable in other domains" asserted and never
// demonstrated. This module makes the claim checkable instead of trusted:
//
//   claimed   — the capsule's own typed links point into another domain
//   probed    — a transfer probe appears in the receipt
//   demonstrated — that probe was SUPPORTED and EXECUTED, not simulated
//
// It reports; it does not approve. Promotion policy stays where it already lives.


export interface TransferCoverage {
  /** Linked into a different domain, derived from the capsule's own links. */
  claimed: boolean;
  /** A transfer probe was run at all. */
  probed: boolean;
  /** Transfer was actually shown, not merely attempted. */
  demonstrated: boolean;
  reason: string;
}

/** Minimal shape of the receipt fields this reads. Extra fields are ignored. */
export interface ReceiptLike {
  demonstrations?: Array<{
    probe?: { kind?: unknown; claimedCapability?: unknown };
    status?: unknown;
    execution?: unknown;
  }>;
}

/**
 * Linked capsules that live in a different domain.
 *
 * Domain identity is the capsule's own recorded `sourceSchema`, so this is derived
 * from what was stored rather than from a keyword list. An empty `sourceSchema` on
 * either side is not evidence of a different domain and is skipped.
 */
export function crossDomainLinks(
  capsule: {
    id?: string;
    sourceSchema?: string | null;
    relatedIds?: string[];
    graph?: { macroParent?: string; microChildren?: string[] } | undefined;
  },
  lookup: (id: string) => { id?: string; sourceSchema?: string | null } | undefined,
): string[] {
  const own = String(capsule.sourceSchema || "").trim().toLowerCase();
  if (!own) return [];
  const candidates = new Set<string>([
    ...(capsule.relatedIds || []),
    ...(capsule.graph?.microChildren || []),
    ...(capsule.graph?.macroParent ? [capsule.graph.macroParent] : []),
  ]);
  const out: string[] = [];
  for (const id of candidates) {
    const target = lookup(id);
    if (!target) continue;
    const other = String(target.sourceSchema || "").trim().toLowerCase();
    if (other && other !== own) out.push(id);
  }
  return out;
}

/**
 * Was the cross-domain claim demonstrated, or only asserted?
 *
 * `claimed` comes from `crossDomainLinks`; when it is false the capsule makes no
 * cross-domain claim and this reports that plainly rather than inventing a gap.
 */
export function transferCoverage(receipt: ReceiptLike, opts: { claimed: boolean }): TransferCoverage {
  const demonstrations = Array.isArray(receipt?.demonstrations) ? receipt.demonstrations : [];
  const transfers = demonstrations.filter((item) => String(item?.probe?.kind || "") === "transfer");
  if (!opts.claimed) {
    return {
      claimed: false,
      probed: transfers.length > 0,
      demonstrated: transfers.some(
        (item) => String(item?.status) === "supported" && String(item?.execution) === "executed",
      ),
      reason: "no cross-domain link recorded, so transfer was not claimed for this capsule",
    };
  }
  if (!transfers.length) {
    return {
      claimed: true,
      probed: false,
      demonstrated: false,
      reason:
        "cross-domain applicability is claimed (typed links cross domains) but no transfer probe was run: TRANSFER UNVERIFIED — this is not evidence that the capability works elsewhere",
    };
  }
  const demonstrated = transfers.some(
    (item) => String(item?.status) === "supported" && String(item?.execution) === "executed",
  );
  if (demonstrated) {
    return {
      claimed: true,
      probed: true,
      demonstrated: true,
      reason: "a transfer probe was executed on a changed example and came back supported",
    };
  }
  const blocked = transfers.find((item) => String(item?.status) !== "supported") || transfers[0];
  return {
    claimed: true,
    probed: true,
    demonstrated: false,
    reason:
      `transfer probe ran but is not demonstrated (status=${String(blocked?.status)}, ` +
      `execution=${String(blocked?.execution)}): a simulated or deficient transfer is an unverified claim`,
  };
}

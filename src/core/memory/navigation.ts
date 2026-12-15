/**
 * Capsule navigation — a cheap whole-knowledge map, and a deterministic dive
 * into one named capsule, one band at a time.
 *
 * The retrieval service is query-first: it *ranks the corpus for a question*.
 * That is the right shape for "answer this", and the wrong shape for "show me
 * what you know so I can decide where to go". Nothing could navigate the store
 * directly: `memory_list` returned metadata without links, and `memory_read`
 * always went through ranking, so naming a capsule did not guarantee serving it.
 *
 * These two read-only projections add the missing direction using primitives that
 * already exist — `bandContent` (human-readable canonical 4+2 projection) and
 * `edgesFromCapsule` (typed coalition links). No second memory stack, no parallel
 * renderer, no new storage.
 *
 * Invariants: neither function ranks, embeds, approves, promotes, re-scopes or
 * mutates a capsule. `map` is a bounded index of what exists; `open` returns the
 * bands of the capsule the caller named and nothing else.
 */

import { createHash } from "crypto";
import { bandContent } from "./bands";
import { edgesFromCapsule, resolveGraph, type EdgeKind } from "./coalition";
import { corpusSliceAddress } from "../media/corpus-address";
import { capsuleStatus, populatedLayers, tokenize, type Capsule } from "./capsule";
import { baseRelevance, salience } from "./field";

/** Canonical band order. E is a support plane, not a depth step. */
export const BAND_ORDER = ["B0", "B1", "B2", "B3", "E"] as const;
export type CapsuleBand = (typeof BAND_ORDER)[number];

const BAND_ROLE: Record<CapsuleBand, string> = {
  B0: "activation / cue",
  B1: "kernel / grasp",
  B2: "generative model / enact",
  B3: "calibration field",
  E: "evidence + exactness plane",
};

export interface CapsuleBandInfo {
  band: CapsuleBand;
  populated: boolean;
  chars: number;
}

/** Which of the 4+2 planes actually carry content, and how much. */
export function capsuleBandInfo(capsule: Capsule): CapsuleBandInfo[] {
  return BAND_ORDER.map((band) => {
    const text = bandContent(capsule, band);
    return { band, populated: text.trim().length > 0, chars: text.length };
  });
}

/** Compact availability token, e.g. "B0 B1 B2 E". Honest about gaps. */
export function bandToken(capsule: Capsule): string {
  const populated = capsuleBandInfo(capsule).filter((info) => info.populated).map((info) => info.band);
  return populated.length ? populated.join(" ") : "(no populated bands)";
}

export interface CapsuleMapRow {
  id: string;
  scope: string;
  status: string;
  kind: string;
  role?: string;
  title: string;
  cue: string;
  bands: string;
  links: string;
  parent?: string;
  children: number;
}

function collapse(text: string, limit: number): string {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

function linkSummary(capsule: Capsule): { text: string; total: number } {
  const edges = edgesFromCapsule(capsule);
  if (!edges.length) return { text: "no links", total: 0 };
  const byKind = new Map<EdgeKind, number>();
  for (const edge of edges) byKind.set(edge.kind, (byKind.get(edge.kind) || 0) + 1);
  return {
    text: [...byKind.entries()].map(([kind, count]) => `${kind}×${count}`).join(" "),
    total: edges.length,
  };
}

/**
 * Bounded overview of the store: one line per capsule, grouped by coalition
 * parent, with the cue and the typed links. Bodies are never included — a model
 * reads this to decide what is worth opening.
 */
export function renderCapsuleMap(
  rows: Array<{ capsule: Capsule; scope: string }>,
  opts?: { limit?: number; cueChars?: number; query?: string },
): { text: string; shown: number; total: number; truncated: boolean } {
  const limit = Math.max(1, Math.min(500, Math.floor(opts?.limit ?? 200)));
  const cueChars = Math.max(40, Math.min(400, Math.floor(opts?.cueChars ?? 120)));
  const query = String(opts?.query || "").trim();
  const queryTerms = query ? tokenize(query) : [];
  // SELECT by importance, then group for display. The bound used to keep whichever
  // capsules sorted first by parent and title, so with a large memory the index
  // dropped exactly the capsules the task needed and kept alphabetically early
  // filler. Ranking uses what the harness already records: query relevance when a
  // query is given, otherwise the capsule's own track record and richness.
  const importance = (capsule: Capsule): number[] => {
    if (queryTerms.length) {
      const relevance = baseRelevance(capsule, queryTerms, query);
      return [relevance > 0 ? 1 : 0, salience(capsule, relevance), capsule.updatedAt || 0];
    }
    return [
      (Number(capsule.wins) || 0) + (Number(capsule.uses) || 0),
      populatedLayers(capsule).length,
      capsule.updatedAt || 0,
    ];
  };
  const byImportance = [...rows].sort((a, b) => {
    const left = importance(a.capsule);
    const right = importance(b.capsule);
    for (let i = 0; i < left.length; i += 1) {
      if (left[i] !== right[i]) return right[i] - left[i];
    }
    return a.capsule.title.localeCompare(b.capsule.title) || a.capsule.id.localeCompare(b.capsule.id);
  });
  const kept = byImportance.slice(0, limit);
  const truncated = byImportance.length > kept.length;
  const sorted = [...kept].sort((a, b) => {
    const parentA = resolveGraph(a.capsule).macroParent || "";
    const parentB = resolveGraph(b.capsule).macroParent || "";
    if (parentA !== parentB) return parentA.localeCompare(parentB);
    return a.capsule.title.localeCompare(b.capsule.title) || a.capsule.id.localeCompare(b.capsule.id);
  });
  const shown = sorted;

  const groups = new Map<string, CapsuleMapRow[]>();
  for (const { capsule, scope } of shown) {
    const graph = resolveGraph(capsule);
    const key = graph.macroParent ? `child of ${graph.macroParent}` : "(top level)";
    const links = linkSummary(capsule);
    const row: CapsuleMapRow = {
      id: capsule.id,
      scope,
      status: capsuleStatus(capsule),
      kind: capsule.kind,
      ...(capsule.role ? { role: capsule.role } : {}),
      title: capsule.title,
      cue: collapse(capsule.trigger, cueChars),
      bands: bandToken(capsule),
      links: links.text,
      ...(graph.macroParent ? { parent: graph.macroParent } : {}),
      children: (graph.microChildren ?? []).length,
    };
    const list = groups.get(key) || [];
    list.push(row);
    groups.set(key, list);
  }

  const lines: string[] = [
    `## CAPSULE MAP — ${shown.length} of ${byImportance.length} approved capsule(s)`,
    "One line per capsule: id · scope/status · kind/role · bands populated · cue · typed links.",
    "Open any capsule with memory_open(id, throughBand) — B0 first, then deeper only where it helps.",
    "",
  ];
  for (const [key, list] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`### ${key}  (${list.length})`);
    for (const row of list) {
      lines.push(
        `- ${row.id} · ${row.scope}/${row.status} · ${row.kind}${row.role ? `/${row.role}` : ""}` +
          `${row.children ? ` · ${row.children} children` : ""} · bands ${row.bands} · links ${row.links}`,
      );
      lines.push(`    ${row.title}`);
      if (row.cue) lines.push(`    cue: ${row.cue}`);
    }
    lines.push("");
  }
  if (truncated) {
    lines.push(
      `… ${byImportance.length - shown.length} more capsule(s) ranked below this bound (the list above is the most important, not an arbitrary slice). Raise limit, or reach one by name with memory_open(id).`,
    );
  }
  lines.push(
    "No capsule was opened, ranked, promoted or changed by this call; bands are content availability, not a quality claim.",
  );
  return { text: lines.join("\n"), shown: shown.length, total: byImportance.length, truncated };
}

export interface CapsuleOpenResult {
  text: string;
  bandsServed: CapsuleBand[];
  deeperBands: CapsuleBand[];
  links: Array<{ kind: EdgeKind; to: string }>;
  chars: number;
  cursors?: CapsuleBandCursor[];
  page?: CapsuleBandCursor & { totalChars: number; nextOffset?: number };
}

export interface CapsuleBandCursor {
  band: CapsuleBand;
  offset: number;
  revision: string;
}

/** Revisions identify the exact projected text, not its mutable lifecycle counters. */
function bandRevision(capsule: Capsule, scope: string | undefined, band: CapsuleBand, content: string): string {
  return createHash("sha256").update(JSON.stringify([scope || "", capsule.id, band, content])).digest("hex");
}

function splitPair(content: string, index: number): boolean {
  return index > 0 && index < content.length &&
    ((content.charCodeAt(index - 1) & 0xfc00) === 0xd800 && (content.charCodeAt(index) & 0xfc00) === 0xdc00 ||
     content[index - 1] === "\r" && content[index] === "\n");
}

function pageEnd(content: string, offset: number, limit: number): number {
  const end = Math.min(content.length, offset + limit);
  return splitPair(content, end) ? end - 1 : end;
}

/**
 * Open ONE named capsule up to a band ceiling. Deterministic: the same capsule and
 * ceiling always produce the same bands. The remaining deeper bands are named so
 * the model can decide whether to come back for more context.
 */
export function renderCapsuleOpen(
  capsule: Capsule,
  opts?: {
    throughBand?: CapsuleBand; includeLinks?: boolean; bandChars?: number; scope?: string;
    offset?: number; revision?: string;
  },
): CapsuleOpenResult {
  const throughBand: CapsuleBand = BAND_ORDER.includes(opts?.throughBand as CapsuleBand)
    ? (opts!.throughBand as CapsuleBand)
    : "B0";
  const bandChars = Math.max(200, Math.min(20_000, Math.floor(Number(opts?.bandChars) || 4_000)));
  if (opts?.offset !== undefined) {
    const offset = opts.offset;
    const content = bandContent(capsule, throughBand);
    const revision = bandRevision(capsule, opts.scope, throughBand, content);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > content.length || splitPair(content, offset)) {
      throw new RangeError("Invalid memory_open offset. Start this band at offset=0.");
    }
    if ((offset > 0 || opts.revision !== undefined) && opts.revision !== revision) {
      throw new RangeError("Missing or stale memory_open revision. Restart this band at offset=0 without a revision.");
    }
    const end = pageEnd(content, offset, Math.min(4_000, bandChars));
    const slice = content.slice(offset, end);
    const more = end < content.length;
    const header = `memory_open throughBand=${throughBand} [${offset},${end})/${content.length} · revision=${revision}` +
      (more ? ` · continue with offset=${end} and this revision` : " · end");
    return {
      text: `${header}\n${slice}`,
      bandsServed: [throughBand], deeperBands: [], links: [], chars: slice.length,
      page: { band: throughBand, offset, revision, totalChars: content.length, ...(more ? { nextOffset: end } : {}) },
    };
  }
  const includeLinks = opts?.includeLinks !== false;
  const info = capsuleBandInfo(capsule);
  const ceiling = BAND_ORDER.indexOf(throughBand);
  const bandsServed = BAND_ORDER.slice(0, ceiling + 1);
  const deeperBands = info
    .filter((item) => BAND_ORDER.indexOf(item.band) > ceiling && item.populated)
    .map((item) => item.band);
  const graph = resolveGraph(capsule);

  // The navigation header may expose a verified address, never the cold
  // evidence body. Only include a named section if the card claims that same
  // slice and its stored SHA prefix agrees with the canonical corpus identity.
  const sourceHash = String(capsule.sourceHash || "").replace(/^sha256:/i, "").toLowerCase();
  const address = /^[a-f0-9]{12,64}$/.test(sourceHash) ? "sha256:" + sourceHash.slice(0, 12) : "";
  const locator = String(capsule.evidence || "").slice(0, 300).split(/\r?\n/, 1)[0].trim()
    .match(/^sha256:([a-f0-9]{12,64})\s+·\s+([\p{L}\d _-]{1,72}\s+(§[\p{L}\d._-]{1,64}))$/iu);
  const section = locator && sourceHash.startsWith(locator[1].toLowerCase()) &&
    String(capsule.sliceIdentity || "").split(/[\s·]/).includes(locator[3]) ? " · " + locator[2] : "";

  const lines: string[] = [
    `## CAPSULE ${capsule.id}`,
    `title: ${capsule.title}`,
    `status/scope: ${capsuleStatus(capsule)}${opts?.scope ? `/${opts.scope}` : ""} · kind ${capsule.kind}` +
      `${capsule.role ? ` · role ${capsule.role}` : ""}` +
      `${capsule.sourceSchema ? ` · schema ${capsule.sourceSchema}` : ""}`,
    `bands populated: ${bandToken(capsule)} · serving through ${throughBand}`,
    `use record: ${capsule.uses} use(s) / ${capsule.wins} win(s) — lived history, not authority`,
    ...(capsule.capsuleHint ? [`family hint: ${capsule.capsuleHint}`] : []),
    // Provenance: a capsule that cannot be traced is a claim. The corpus hash the
    // ingest recorded is the same hash the retained source is filed under, so the
    // address here is directly reopenable with evidence_open.
    ...(address ? ["source: " + address + section] : []),
    ...(capsule.sliceIdentity ? [`slice: ${capsule.sliceIdentity}`] : []),
    ...(capsule.sourceHash
      ? [`retained source: ${corpusSliceAddress(capsule.sourceHash)} — evidence_open returns its retained index (chunks or grounded excerpts) or one exact slice`]
      : []),
    ...(capsule.reconstructionContract?.promisedGrades?.length
      ? [`promised grades: ${capsule.reconstructionContract.promisedGrades.join(", ")}`]
      : []),
    "",
  ];

  let chars = 0;
  const cursors: CapsuleBandCursor[] = [];
  for (const band of bandsServed) {
    const content = bandContent(capsule, band);
    lines.push(`### ${band} — ${BAND_ROLE[band]}`);
    if (!content) {
      lines.push(band === "B0" ? "(this capsule has no cue text)" : "(empty — nothing stored at this band)");
    } else {
      const end = pageEnd(content, 0, bandChars);
      const slice = content.slice(0, end);
      chars += slice.length;
      lines.push(slice);
      if (end < content.length) {
        const revision = bandRevision(capsule, opts?.scope, band, content);
        cursors.push({ band, offset: end, revision });
        lines.push(`… [partial; ${content.length - end} more characters. Continue memory_open throughBand=${band} offset=${end} revision=${revision}]`);
      }
    }
    lines.push("");
  }

  lines.push(
    deeperBands.length
      ? `deeper context available on request: ${deeperBands.join(", ")} — call memory_open again with throughBand=${deeperBands[deeperBands.length - 1]} only if the task needs it.`
      : "no deeper bands are populated for this capsule.",
  );

  const links: Array<{ kind: EdgeKind; to: string }> = [];
  if (includeLinks) {
    for (const edge of edgesFromCapsule(capsule)) links.push({ kind: edge.kind, to: edge.to });
    lines.push(
      "",
      links.length
        ? `links (typed, from the capsule's own coalition graph — open any of them the same way):\n${links
            .map((link) => `  - ${link.kind} → ${link.to}`)
            .join("\n")}`
        : "links: none recorded.",
    );
    if (graph.contradict?.length) {
      lines.push(`conflicts recorded: ${graph.contradict.join(", ")} — both sides stay linked; neither is overwritten.`);
    }
  }
  lines.push("", "Read-only: this call did not rank, approve, promote or modify anything.");

  return { text: lines.join("\n"), bandsServed: [...bandsServed], deeperBands, links, chars,
    ...(cursors.length ? { cursors } : {}) };
}

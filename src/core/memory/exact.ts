// E plane — exact atoms (formula, quote, threshold, checksum, citation…).
// Reconstructability lives in Cue/Grasp/Enact + Exact atoms — NOT in a local file path.
// Local paths are FORBIDDEN (source may be deleted; paths invite lazy reopen).
// Durable provenance MAY include research identity: title, site, book, page/span anchors,
// https URL, content hash — anything useful for validation that survives moving the file.

import * as crypto from "crypto";

export type ExactAtomKind =
  | "formula"
  | "quote"
  | "threshold"
  | "checksum"
  | "source_anchor"
  | "constant"
  /** Verbatim reconstructable fragment (CSS rule, API shape, clause) — not a whole chapter. */
  | "snippet"
  /** Citation pin: page/section/time/span within a named source (not a disk path). */
  | "citation"
  /** Soft pointer to another capsule id (prefer relatedIds for graph; atom for inline E). */
  | "peer_ref"
  /** Source-supported endpoint / state recognition (what “done” looks like). */
  | "calibration"
  /** Explicit gap the source does not resolve — do not invent. */
  | "uncertainty"
  /** Compiler/architect inference explicitly tagged as non-source. */
  | "inference";

export interface ExactAtom {
  kind: ExactAtomKind;
  value: string;
  /** Optional unit / label. */
  label?: string;
  /** Content checksum for tamper awareness. */
  checksum?: string;
  /** Schema/version of this atom shape. */
  version?: number;
  /** Field-level span hint (e.g. "method lines 21-29") — never a disk path. */
  sourceRef?: string;
}

const KINDS: ExactAtomKind[] = [
  "formula",
  "quote",
  "threshold",
  "checksum",
  "source_anchor",
  "constant",
  "snippet",
  "citation",
  "peer_ref",
  "calibration",
  "uncertainty",
  "inference",
];

/** Provenance keys allowed in the evidence facet (research identity, not disk). */
const PROVENANCE_KEY =
  /^(title|site|book|author|publisher|work|source|page|pages|span|anchors?|section|chapter|doi|isbn|pmid|url|http|https|sha256|field|timings?|ingredients?|method|notes?)\s*:/i;

export function checksumAtom(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

export function normalizeExactAtoms(raw: unknown): ExactAtom[] {
  if (!Array.isArray(raw)) return [];
  const out: ExactAtom[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const kind = String(o.kind ?? "constant") as ExactAtomKind;
    const value = String(o.value ?? "").trim();
    if (!value) continue;
    const sourceRef =
      typeof o.sourceRef === "string" ? stripLocalPathsFromProvenance(o.sourceRef) : undefined;
    const atom: ExactAtom = {
      kind: KINDS.includes(kind) ? kind : "constant",
      // Storage preserves the complete atom. Serving and active-context
      // budgets may expose a stable excerpt/reference, but ingest must never
      // silently destroy exact code, formulae, clauses, or quotations merely
      // because an older display heuristic preferred short fields.
      value,
      label: typeof o.label === "string" ? o.label : undefined,
      checksum: typeof o.checksum === "string" ? o.checksum : checksumAtom(value),
      version: typeof o.version === "number" ? o.version : 1,
      sourceRef: sourceRef || undefined,
    };
    // Never keep atoms whose value is only a local path.
    if (isLocalFileLocator(atom.value) && atom.value.length < 800) continue;
    out.push(atom);
  }
  return out;
}

/** True when evidence looks like a bare file/URL locator. */
export function isLocatorPointer(evidence: string): boolean {
  const e = String(evidence || "").trim();
  if (!e) return false;
  return (
    /^(https?:\/\/|file:|sha256:|\.clasp\/)/i.test(e) ||
    /^[A-Za-z]:[\\/]/.test(e) ||
    /^\/(?!\/)/.test(e) ||
    isBareFilename(e)
  );
}

function isBareFilename(e: string): boolean {
  return (
    /^[^\n\\/]+$/i.test(e) &&
    /\.(pdf|md|txt|html?|css|js|ts|tsx|docx?|epub|png|jpe?g|webp|mp4|mov)(\b|$)/i.test(e)
  );
}

/**
 * Local disk path (Windows/Unix/file:) — not a durable retrieval key.
 * After ingest the user may delete the source; capsules must still work.
 * Multi-line evidence: true if any non-provenance-key line is a path.
 */
export function isLocalFileLocator(evidence: string): boolean {
  const e = String(evidence || "").trim();
  if (!e) return false;
  if (/^https?:\/\//i.test(e)) return false;
  if (/^sha256:/i.test(e)) return false;
  // Title/site · https://… provenance is durable — not a disk path key.
  // Still reject when a Windows/file: path appears alongside the URL.
  if (
    /https?:\/\//i.test(e) &&
    !/^[A-Za-z]:[\\/]/.test(e) &&
    !/^file:/i.test(e) &&
    !/(^|[\s·|,;])[A-Za-z]:[\\/]/.test(e) &&
    !/(^|[\s·|,;])file:/i.test(e)
  ) {
    return false;
  }
  if (/\n/.test(e)) {
    return e.split(/\n/).some((line) => {
      const t = line.trim();
      if (!t) return false;
      if (PROVENANCE_KEY.test(t)) return false;
      return isLocalFileLocator(t);
    });
  }
  if (PROVENANCE_KEY.test(e) && !/^[A-Za-z]:[\\/]/.test(e) && !/^file:/i.test(e)) {
    // "title: Foo.pdf" is a research title line, not a disk path.
    return false;
  }
  if (/^file:/i.test(e)) return true;
  if (/^[A-Za-z]:[\\/]/.test(e)) return true;
  if (/^\/(?!\/)/.test(e) && /\.\w{1,8}\b/.test(e)) return true;
  // Division and a decimal literal can coexist in an exact formula. Ignore
  // decimal points as file suffixes there, retaining other extensions and
  // explicit relative/Windows paths. Never edit the stored evidence itself.
  if (/[\\/]/.test(e) && /\.\w{1,8}\b/.test(e)) {
    if (/\\|^\.\.?\//.test(e)) return true;
    const arithmetic = /[=()+*]|(?:^|[\s,])\d+\.\d+\s*\/|\/\s*\d+\.\d+(?:$|[\s,])/.test(e);
    if (!arithmetic || /\.\w{1,8}\b/.test(e.replace(/(\d)\.(?=\d)/g, "$1"))) return true;
  }
  if (isBareFilename(e)) return true;
  return false;
}

/** Human research title from a path or filename — never keeps directories. */
export function sourceTitleFromLabel(label: string): string {
  const raw = String(label || "").trim();
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      return u.hostname.replace(/^www\./, "") + (u.pathname.length > 1 ? u.pathname : "");
    } catch {
      return raw.slice(0, 120);
    }
  }
  const base = raw.replace(/^.*[\\/]/, "").replace(/^file:/i, "");
  return base.replace(/\.(pdf|md|txt|html?|docx?|epub)$/i, "").trim() || base.trim();
}

/** Drop path-looking lines; keep title/site/page/sha/https. */
export function stripLocalPathsFromProvenance(text: string): string {
  return String(text || "")
    .split(/\n/)
    .map((l) => l.trim())
    .filter((l) => l && !isLocalFileLocator(l))
    .join("\n")
    .trim();
}

/**
 * Durable provenance for research/validation — never a local file path.
 * Allowed: https, sha256, title/site/book/page/span/field anchors, DOI/ISBN.
 */
export function durableProvenance(opts: {
  evidence?: string;
  sourceLabel?: string;
  sourceHash?: string;
}): string {
  const hash = String(opts.sourceHash || "").trim();
  const sha = hash ? `sha256:${hash.replace(/^sha256:/i, "").slice(0, 12)}` : "";
  const lines: string[] = [];
  const seen = new Set<string>();

  const push = (line: string) => {
    const t = line.trim();
    if (!t || seen.has(t.toLowerCase())) return;
    if (isLocalFileLocator(t) && !PROVENANCE_KEY.test(t)) return;
    seen.add(t.toLowerCase());
    lines.push(t);
  };

  const ingestBlock = (raw: string) => {
    const cleaned = stripLocalPathsFromProvenance(raw);
    if (!cleaned) return;
    if (/^https?:\/\//i.test(cleaned) && !/\n/.test(cleaned)) {
      push(sha && !cleaned.includes("sha256:") ? `${cleaned} · ${sha}` : cleaned);
      return;
    }
    if (/^sha256:/i.test(cleaned) && !/\n/.test(cleaned)) {
      push(cleaned);
      return;
    }
    for (const line of cleaned.split(/\n/)) {
      const t = line.trim();
      if (!t) continue;
      if (isBareFilename(t)) {
        const title = sourceTitleFromLabel(t);
        if (title) push(`title: ${title}`);
        continue;
      }
      if (isLocalFileLocator(t)) continue;
      push(t);
    }
  };

  if (opts.evidence) ingestBlock(String(opts.evidence));

  const label = String(opts.sourceLabel || "").trim();
  if (label) {
    if (/^https?:\/\//i.test(label)) {
      push(label);
    } else {
      const title = sourceTitleFromLabel(label);
      if (title && ![...seen].some((s) => s.includes(title.toLowerCase()))) {
        push(`title: ${title}`);
      }
    }
  }

  if (sha && ![...seen].some((s) => s.includes("sha256:"))) {
    push(sha);
  }

  return lines.join("\n");
}

/** Drop Exact atoms that are just local disk pointers (lazy reopen bait). */
export function sanitizeExactAtomsForStore(atoms: ExactAtom[] | null | undefined): ExactAtom[] {
  const list = atoms || [];
  const out: ExactAtom[] = [];
  for (const a of list) {
    const v = String(a.value || "").trim();
    if (!v) continue;
    if (a.kind === "source_anchor" && isLocalFileLocator(v)) continue;
    if (
      (a.kind === "constant" || a.kind === "citation") &&
      isLocalFileLocator(v) &&
      v.length < 800
    ) {
      continue;
    }
    const sourceRef = a.sourceRef ? stripLocalPathsFromProvenance(a.sourceRef) : undefined;
    out.push(sourceRef === a.sourceRef ? a : { ...a, sourceRef: sourceRef || undefined });
  }
  return out;
}

/**
 * Exact atoms presented as source-exact must be recoverable from retained
 * source evidence. Semantic inferences and provenance pointers are excluded;
 * callers must label reconstructed material as inference instead of laundering
 * it into the lossless plane.
 */
export function ungroundedExactAtoms(
  atoms: ExactAtom[] | null | undefined,
  sourceMap: { evidence?: Array<{ excerpt?: string }> } | null | undefined,
): ExactAtom[] {
  const exactKinds = new Set<ExactAtomKind>([
    "formula", "quote", "threshold", "constant", "snippet", "calibration",
  ]);
  const normalize = (value: string): string => String(value || "")
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  const evidence = (sourceMap?.evidence || [])
    .map((item) => normalize(String(item.excerpt || "")))
    .filter(Boolean);
  if (!evidence.length) return (atoms || []).filter((atom) => exactKinds.has(atom.kind));
  const corpus = evidence.join(" \n ");
  return (atoms || []).filter((atom) => {
    if (!exactKinds.has(atom.kind)) return false;
    const value = normalize(atom.value);
    if (!value) return false;
    if (corpus.includes(value)) return false;
    // Large exact fragments span evidence windows. Require each meaningful
    // segment to occur, rather than accepting a merely similar paraphrase.
    if (value.length > 600) {
      for (let start = 0; start < value.length; start += 400) {
        const segment = value.slice(start, Math.min(value.length, start + 520)).trim();
        if (segment.length >= 32 && !corpus.includes(segment)) return true;
      }
      return false;
    }
    return true;
  });
}

/**
 * Lazy Exact: only a disk/URL path, no capsule-specific atoms.
 * Technique skills/concepts must carry quotes/snippets/thresholds (or peer refs),
 * not just "see this PDF".
 */
export function isLazyPathOnlyExact(opts: {
  evidence?: string;
  exactAtoms?: ExactAtom[] | null;
}): boolean {
  const atoms = opts.exactAtoms || [];
  const evidence = String(opts.evidence || "").trim();
  if (!atoms.length) {
    return !!evidence && isLocatorPointer(evidence);
  }
  const substantive = atoms.filter(
    (a) =>
      a.kind !== "source_anchor" &&
      a.kind !== "checksum" &&
      a.kind !== "peer_ref",
  );
  if (substantive.length > 0) return false;
  // Only locators / checksums / peer_refs — still lazy for a technique card.
  const onlyLocators = atoms.every(
    (a) =>
      a.kind === "source_anchor" ||
      a.kind === "checksum" ||
      (a.kind === "constant" && isLocatorPointer(a.value)),
  );
  return onlyLocators && (!!evidence || atoms.some((a) => a.kind === "source_anchor"));
}

/** True when capsule carries calibration / uncertainty / inference structure. */
export function hasCalibrationSignals(opts: {
  procedure?: string;
  exactAtoms?: ExactAtom[] | null;
  b2Calibration?: boolean;
}): boolean {
  if (opts.b2Calibration) return true;
  const atoms = opts.exactAtoms || [];
  if (atoms.some((a) => a.kind === "calibration" || a.kind === "uncertainty")) return true;
  const p = String(opts.procedure || "");
  return /\b(calibration|unresolved|uncertainty)\s*:/i.test(p);
}

/** Render E plane for audit serve / Memory UI. */
export function renderExactAtoms(atoms: ExactAtom[]): string {
  if (!atoms.length) return "";
  return atoms
    .map((a) => {
      const bits = [`${a.kind}: ${a.value}`];
      if (a.label) bits.push(`(${a.label})`);
      if (a.checksum) bits.push(`chk=${a.checksum}`);
      if (a.sourceRef) bits.push(`@${a.sourceRef}`);
      return bits.join(" ");
    })
    .join("\n");
}

/**
 * Compact multi-line block for Memory card "links" facet.
 * Peers first. Local file paths omitted (source may be deleted).
 * Durable research provenance (title/site/page/sha/https) is shown.
 */
export function formatAnchorFacet(opts: {
  evidence?: string;
  exactAtoms?: ExactAtom[] | null;
  relatedIds?: string[] | null;
  includeExact?: boolean;
}): string {
  const lines: string[] = [];
  const peers = (opts.relatedIds || []).filter(Boolean);
  if (peers.length) {
    lines.push(`peers: ${peers.slice(0, 12).join(", ")}${peers.length > 12 ? "…" : ""}`);
  }
  if (opts.includeExact !== false) {
    const atoms = opts.exactAtoms || [];
    if (atoms.length) {
      lines.push("exact:");
      for (const a of atoms.slice(0, 24)) {
        const head = a.label ? `${a.kind} (${a.label})` : a.kind;
        const val = a.value.length > 320 ? `${a.value.slice(0, 320)}…` : a.value;
        const span = a.sourceRef ? ` @${a.sourceRef}` : "";
        lines.push(`  · ${head}: ${val}${span}`);
      }
      if (atoms.length > 24) lines.push(`  · … +${atoms.length - 24} more`);
    }
  }
  const ev = durableProvenance({ evidence: String(opts.evidence || "").trim() });
  if (ev) {
    lines.push("provenance:");
    for (const line of ev.split(/\n/)) {
      lines.push(`  ${line}`);
    }
  }
  return lines.join("\n");
}

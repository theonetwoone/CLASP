/**
 * COLD tier — a re-materialising index over what a compaction pass evicted.
 *
 * WHY THIS EXISTS
 * ---------------
 * Compaction in `agent/compaction.ts` keeps a hot tail verbatim, distils the
 * middle into warm `EphemeralCapsule`s and elides old tool bodies. Every one of
 * those steps removes exact text from the live prompt, and until now nothing
 * could put the original text back: the removal was one-way. The DeepSeek V4.1
 * analogue (`docs/harness-deepseek-architecture-spec.md` §2) keeps a cold tier
 * that can re-materialise exact text on demand, and requires "zero lost anchors
 * — every evicted block must still resolve through the cold index".
 *
 * WHAT IS STORED PER EVICTED BLOCK
 * --------------------------------
 *   (a) an ANCHOR — workspace path, byte and/or line range, and the sha256 the
 *       reading tool declared, when the block came from a file read. All of it is
 *       parsed from the tool's own receipt text (`tools/fs.ts`); no anchor is
 *       invented when the receipt does not declare one.
 *   (b) TRIGGER KEYS derived from the block's own text by `triggerKeysFor`, the
 *       existing B0 key derivation in `memory/activation.ts` — the same function
 *       the capsule router uses. There is deliberately no second tokenizer here.
 *   (c) the EXACT text, plus a sha256 computed over it, so `resolve()` is an
 *       integrity check and not a promise.
 *
 * `resolve(id)` re-materialises the exact text and returns `null` if the stored
 * text no longer hashes to the recorded content hash. `resolvable(id)` is the
 * boolean form. `report(evictions)` answers "every eviction reversible" for a
 * whole pass, and returns `"unknown"` rather than a fabricated rate when there
 * was nothing to measure.
 *
 * THE NARROWING CAST, AND WHY IT IS FAITHFUL
 * -----------------------------------------
 * `triggerKeysFor` takes a `Capsule`; for an evicted block there is no capsule.
 * It reads exactly two fields — `capsule.id` and `capsule.trigger` (via
 * `declaredActivationContract`, which reads `capsule.trigger` only) — so a
 * minimal carrier is cast rather than a fake capsule being fabricated.
 * `prototype/mechanism2-cold-index-probe.cjs` proves the fidelity by deriving
 * keys for the same text through a fully populated capsule and comparing.
 */
import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { Capsule, termHit } from "../memory/capsule";
import { taskTokensFor, triggerKeysFor } from "../memory/activation";
import type { ChatMessage } from "../providers/types";

const MAX_TRIGGER_KEYS_PER_BLOCK = 24;
const DEFAULT_LOOKUP_LIMIT = 8;
/** Bounded so a pathological block cannot make the receipt unbounded. */
const MAX_INDEXED_BLOCKS = 512;

export type ColdAnchorKind = "file-lines" | "file-bytes" | "file-unknown" | "tool-output" | "message";
export type ColdEvictionReason =
  | "evicted-message"
  | "elided-body"
  | "evicted-and-elided"
  | "repair-drop"
  /**
   * An EXACT byte-identical repeat of a message the window already carries.
   *
   * MEASURED (owner's run `run_mus2zgiw_kjzeyo`, child `_b1_pkg1`, the NORDFIX redesign): its own
   * compaction receipts show the same 5,784-byte user message preserved SIX times in one window
   * (digest `8cf8291c550876f8`, at positions 2, 3, 4 in pass 1 and 2, 3, 4 in pass 2), because the
   * repeat-aware drop test is a MULTISET count — a duplicate that still has a surviving copy is
   * classified "preserved" by construction, so the pass that reported `dropped: 0 message(s), 0 bytes`
   * was telling the truth about what it removed and passing the duplication through.
   *
   * Every one of those copies was replayed on every subsequent provider call, which is the prompt
   * growth that exhausted the package's allowance.
   */
  | "identical-repeat";

export interface ColdAnchor {
  kind: ColdAnchorKind;
  /** Workspace-relative path, only when the tool receipt declared one. */
  path?: string;
  /** Byte window the read declared, when it declared one. */
  bytes?: { start: number; end: number; total?: number };
  /** Line range actually present in the block, when the body is line-numbered. */
  lines?: { start: number; end: number; total?: number };
  /** sha256 the tool declared for the source file (may be a prefix). */
  sha256?: string;
  /** True when the declared hash is shorter than a full 64-hex digest. */
  sha256Prefix?: boolean;
  /** sha256 this index computed over the exact stored text. Always present. */
  contentSha256: string;
  /** Index of the message this block came from, in the pre-compaction history. */
  messageIndex: number;
  role: string;
  tool?: string;
}

export interface ColdEntry {
  /** Stable id: `<runKey>:<messageIndex>:<blockOrdinal>`. */
  id: string;
  anchor: ColdAnchor;
  /** EXACT text as it existed before compaction. */
  text: string;
  chars: number;
  bytes: number;
  firstLine: string;
  /** Keys derived by `triggerKeysFor` from this block's own text. */
  triggerKeys: string[];
  /** Whole-message pack this block belongs to. */
  packId: string;
  packIndex: number;
  blockOrdinal: number;
  reason: ColdEvictionReason;
}

export interface ColdPack {
  id: string;
  /** The eviction key this pack was built from (`msg:<n>`, `repair:<n>`, …). */
  sourceId: string;
  messageIndex: number;
  role: string;
  tool?: string;
  reason: ColdEvictionReason;
  chars: number;
  entryIds: string[];
  /** Original message text, exactly as it left the prompt. */
  text: string;
  contentSha256: string;
}

export interface ColdLookupHit {
  id: string;
  packId: string;
  hits: number;
  specificity: number;
  matchedKeys: string[];
  anchor: ColdAnchor;
  firstLine: string;
  chars: number;
}

export interface ColdIndexCost {
  buildMs: number;
  blocks: number;
  packs: number;
  triggerKeys: number;
  /** Bytes of the serialised key table + postings + anchors (text excluded — it
   * is the evicted content itself, already accounted for in `textBytes`). */
  indexBytes: number;
  /** Bytes of exact text retained so an eviction can be reversed. */
  textBytes: number;
  sha256Reads: number;
  anchoredReads: number;
}

export interface ColdIndex {
  runKey: string;
  packs: ColdPack[];
  entries: ColdEntry[];
  /** trigger key → cold entry ids, insertion-ordered. */
  postings: Map<string, string[]>;
  cost: ColdIndexCost;
  /** `fresh` = built from this pass's evictions, `reopened` = re-materialised after a restart. */
  source: "fresh" | "reopened";
  resolve(id: string): string | null;
  resolvable(id: string): boolean;
  lookup(query: string, opts?: { limit?: number }): ColdLookupHit[];
  report(evictions: ColdEviction[]): ColdReconstructionReport;
  receipt(evictions?: ColdEviction[]): ColdIndexReceipt;
}

/**
 * The behaviour of a cold index over already-built parts.
 *
 * ONE implementation for both entry points. `buildColdIndex` and `reopenColdIndex` must not be able
 * to diverge: if a reopened index resolved text its build would have refused, "reversible across a
 * restart" would be true only in the weaker, unproven sense. The integrity gate below is the same
 * code on both paths, and the persisted file carries the hashes it needs to run it.
 */
function assembleColdIndex(parts: {
  runKey: string;
  packs: ColdPack[];
  entries: ColdEntry[];
  postings: Map<string, string[]>;
  cost: ColdIndexCost;
  source: "fresh" | "reopened";
}): ColdIndex {
  const { runKey, packs, entries, postings, cost, source } = parts;
  const byId = new Map(entries.map((entry) => [entry.id, entry]));

  const resolve = (id: string): string | null => {
    const entry = byId.get(String(id || ""));
    if (!entry) return null;
    // Integrity gate: a mutated or truncated retained body is NOT a resolution.
    return sha256(entry.text) === entry.anchor.contentSha256 ? entry.text : null;
  };

  const lookup = (query: string, lookupOpts: { limit?: number } = {}): ColdLookupHit[] => {
    const tokens = taskTokensFor(String(query || ""));
    if (!tokens.length) return [];
    const scored: ColdLookupHit[] = [];
    for (const entry of entries) {
      let hits = 0;
      let specificity = 0;
      const matchedKeys: string[] = [];
      for (const key of entry.triggerKeys) {
        if (tokens.some((token) => termHit(key, token))) {
          hits += 1;
          specificity = Math.max(specificity, key.length);
          matchedKeys.push(key);
        }
      }
      if (!hits) continue;
      scored.push({
        id: entry.id,
        packId: entry.packId,
        hits,
        specificity,
        matchedKeys,
        anchor: entry.anchor,
        firstLine: entry.firstLine,
        chars: entry.chars,
      });
    }
    scored.sort(
      (a, b) => b.hits - a.hits || b.specificity - a.specificity || a.id.localeCompare(b.id),
    );
    const limit = Math.max(1, Math.min(64, Math.floor(lookupOpts.limit ?? DEFAULT_LOOKUP_LIMIT)));
    return scored.slice(0, limit);
  };

  const report = (all: ColdEviction[]): ColdReconstructionReport => {
    const wanted = [...new Map(all.map((item) => [evictionKey(item), item])).values()];
    const unresolvedIds: string[] = [];
    const missingSources: string[] = [];
    let resolvableBlocks = 0;
    let evictedBlocks = 0;
    for (const item of wanted) {
      const sourceKey = evictionKey(item);
      const pack = packs.find((candidate) => candidate.sourceId === sourceKey);
      if (!pack || !pack.entryIds.length) {
        missingSources.push(sourceKey);
        continue;
      }
      for (const id of pack.entryIds) {
        evictedBlocks += 1;
        if (resolve(id) !== null) resolvableBlocks += 1;
        else unresolvedIds.push(id);
      }
    }
    const rate = evictedBlocks > 0 ? resolvableBlocks / evictedBlocks : "unknown";
    return {
      evictedBlocks,
      resolvableBlocks,
      rate,
      zeroLostAnchors: evictedBlocks > 0 ? unresolvedIds.length === 0 && missingSources.length === 0 : true,
      unresolvedIds,
      missingSources,
    };
  };

  const kinds: Record<string, number> = {};
  for (const entry of entries) kinds[entry.anchor.kind] = (kinds[entry.anchor.kind] || 0) + 1;

  const receipt = (all?: ColdEviction[]): ColdIndexReceipt => ({
    runKey,
    cost,
    source,
    anchors: {
      total: entries.length,
      withPath: entries.filter((entry) => entry.anchor.path).length,
      withRange: entries.filter((entry) => entry.anchor.lines || entry.anchor.bytes).length,
      withDeclaredSha256: entries.filter((entry) => entry.anchor.sha256).length,
      kinds,
    },
    triggerKeys: {
      distinct: postings.size,
      perBlockAvg: entries.length ? Number((entries.reduce((sum, entry) => sum + entry.triggerKeys.length, 0) / entries.length).toFixed(3)) : 0,
      unroutable: entries.filter((entry) => entry.triggerKeys.length === 0).length,
    },
    ...(all ? { reconstruction: report(all) } : {}),
  });

  return {
    runKey,
    packs,
    entries,
    postings,
    cost,
    source,
    resolve,
    resolvable: (id) => resolve(id) !== null,
    lookup,
    report,
    receipt,
  };
}

export interface ColdEviction {
  /** Unique source key. Defaults to `msg:<messageIndex>`; used to merge the
   * several reasons one original message can leave the prompt for. */
  sourceId?: string;
  /** Pre-compaction message index. */
  messageIndex: number;
  /** The exact text that left the prompt. */
  text: string;
  reason: ColdEvictionReason;
  role: string;
  tool?: string;
}

export interface ColdReconstructionReport {
  evictedBlocks: number;
  resolvableBlocks: number;
  /** resolvableBlocks / evictedBlocks, or "unknown" when there was nothing to measure. */
  rate: number | "unknown";
  zeroLostAnchors: boolean;
  unresolvedIds: string[];
  /** Eviction keys that never reached the index at all. */
  missingSources: string[];
}

export interface ColdIndexReceipt {
  runKey: string;
  cost: ColdIndexCost;
  /** `reopened` means this receipt describes an index re-materialised from disk after a restart. */
  source: "fresh" | "reopened";
  anchors: { total: number; withPath: number; withRange: number; withDeclaredSha256: number; kinds: Record<string, number> };
  triggerKeys: { distinct: number; perBlockAvg: number; unroutable: number };
  reconstruction?: ColdReconstructionReport;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** On-disk shape. Versioned so a future change can refuse a file instead of misreading it. */
export interface PersistedColdIndex {
  version: 1;
  runKey: string;
  writtenAt: number;
  packs: ColdPack[];
  entries: ColdEntry[];
  postings: Array<[string, string[]]>;
  cost: ColdIndexCost;
}

/** Where a run's cold index lives. Derived data: deleting the directory loses only reversibility. */
export function coldIndexDir(root: string): string {
  return path.join(root, ".clasp", "cold");
}

export function coldIndexFile(root: string, runKey: string): string {
  const safe = String(runKey || "cold").replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 96) || "cold";
  return path.join(coldIndexDir(root), `${safe}.json`);
}

/**
 * How many run indexes to keep. The cold tier is the ONE thing that makes an eviction reversible, so
 * it cannot be pruned by age alone — but an unbounded directory is its own failure. Oldest-first
 * beyond the cap, and never the file just written.
 */
const MAX_PERSISTED_RUNS = 24;

/**
 * Persist a built index. Best-effort by contract: the cold tier is derived data and a disk failure
 * must not fail the run that produced it — `persisted: false` with the reason is the honest result.
 */
export function persistColdIndex(
  index: ColdIndex,
  root: string,
  opts: { now?: number } = {},
): { persisted: boolean; path: string; bytes?: number; reason?: string } {
  const file = coldIndexFile(root, index.runKey);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload: PersistedColdIndex = {
      version: 1,
      runKey: index.runKey,
      writtenAt: opts.now ?? Date.now(),
      packs: index.packs,
      entries: index.entries,
      postings: [...index.postings],
      cost: index.cost,
    };
    const body = JSON.stringify(payload);
    // Atomic: a torn write would read back as a corrupt index, and "no anchors lost" must not
    // depend on when the process died.
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, body, "utf8");
    fs.renameSync(tmp, file);
    pruneColdIndexes(root, file);
    return { persisted: true, path: file, bytes: Buffer.byteLength(body, "utf8") };
  } catch (error) {
    return {
      persisted: false,
      path: file,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Keep the newest MAX_PERSISTED_RUNS files, oldest first. Never throws. */
function pruneColdIndexes(root: string, keep: string): void {
  try {
    const dir = coldIndexDir(root);
    const files = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => path.join(dir, name));
    if (files.length <= MAX_PERSISTED_RUNS) return;
    const byAge = files
      .map((file) => {
        let mtime = 0;
        try {
          mtime = fs.statSync(file).mtimeMs;
        } catch {
          /* raced with another writer */
        }
        return { file, mtime };
      })
      .filter((entry) => entry.file !== keep)
      .sort((a, b) => a.mtime - b.mtime);
    for (const entry of byAge.slice(0, files.length - MAX_PERSISTED_RUNS)) {
      try {
        fs.rmSync(entry.file, { force: true });
      } catch {
        /* derived data */
      }
    }
  } catch {
    /* derived data */
  }
}

/**
 * Re-materialise a persisted index after a restart.
 *
 * This is the whole point of the cold tier (spec §2: "every evicted block must still resolve through
 * the cold index"). It returns `null` — never a partial index — when the file is absent, malformed,
 * a different version, or has no entries, so a caller can say "not reversible" instead of pretending.
 * Every resolve goes through the SAME integrity gate as a fresh build: a body that no longer hashes
 * to its recorded content hash resolves to `null`.
 */
export function reopenColdIndex(root: string, runKey: string): ColdIndex | null {
  try {
    const raw = fs.readFileSync(coldIndexFile(root, runKey), "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedColdIndex>;
    if (!parsed || parsed.version !== 1) return null;
    if (!Array.isArray(parsed.entries) || !parsed.entries.length) return null;
    if (!Array.isArray(parsed.packs)) return null;
    const postings = new Map<string, string[]>(
      Array.isArray(parsed.postings) ? (parsed.postings as Array<[string, string[]]>) : [],
    );
    const cost: ColdIndexCost = parsed.cost ?? {
      buildMs: 0,
      blocks: parsed.entries.length,
      packs: parsed.packs.length,
      triggerKeys: postings.size,
      indexBytes: Buffer.byteLength(raw, "utf8"),
      textBytes: parsed.entries.reduce((sum, entry) => sum + (Number(entry.bytes) || 0), 0),
      sha256Reads: parsed.entries.length,
      anchoredReads: parsed.entries.filter((entry) => entry.anchor?.path).length,
    };
    return assembleColdIndex({
      runKey: String(parsed.runKey || runKey),
      packs: parsed.packs as ColdPack[],
      entries: parsed.entries as ColdEntry[],
      postings,
      cost,
      source: "reopened",
    });
  } catch {
    return null;
  }
}

/**
 * Structural boundaries inside a tool result. Split only where the tool itself
 * declared a section — `read_files` emits `## READ n/m: <path>` per file
 * (`tools/fs.ts`) — so a block is never cut mid-line. Non-`read_files` results
 * are one block. This is the body `observationSections` in `agent/compaction.ts`
 * already used for `read_files`; it lives here so the cold index and the
 * deterministic capsule path share one implementation.
 */
export function evidenceBlocks(tool: string, content: string): string[] {
  const raw = String(content || "");
  if (tool !== "read_files") return [raw];
  const starts = [...raw.matchAll(/^## READ\s+\d+\/\d+:/gm)].map((match) => match.index || 0);
  if (starts.length <= 1) return [raw];
  return starts
    .slice(0, 24)
    .map((start, index) => raw.slice(start, starts[index + 1] ?? raw.length).trim())
    .filter(Boolean);
}

const READ_FILE_LINES = /^(.+?)\s+\((\d+)\s+lines,\s+(\d+)\s+bytes\)\s+sha256\s+([a-f0-9]{16,64})\s*$/m;
const READ_FILE_BYTES = /^(.+?)\s+\(bytes\s+(\d+)-(\d+)\s+of\s+(\d+);[^\n]*sha256\s+([a-f0-9]{16,64})\)\s*$/m;
const READ_SECTION_HEADER = /^##\s+READ\s+\d+\/\d+:\s*(.+?)\s*$/m;
const NUMBERED_LINE = /^(\d+)\t/gm;
const DECLARED_SHA = /\bsha256\s+([a-f0-9]{16,64})\b/i;

function anchorKindFor(declaredHash?: string): ColdAnchorKind {
  return declaredHash ? "file-unknown" : "tool-output";
}

/**
 * Read the anchor out of the tool's own receipt. Anything the receipt does not
 * declare stays absent — a path, range or hash is never guessed from prose.
 */
function anchorForBlock(
  text: string,
  params: { messageIndex: number; role: string; tool?: string },
): ColdAnchor {
  const block = String(text || "");
  const declared = block.match(DECLARED_SHA);
  const anchor: ColdAnchor = {
    kind: params.role === "tool" ? anchorKindFor(declared?.[1]) : "message",
    contentSha256: sha256(block),
    messageIndex: params.messageIndex,
    role: params.role,
    ...(params.tool ? { tool: params.tool } : {}),
  };

  const linesReceipt = block.match(READ_FILE_LINES);
  const bytesReceipt = block.match(READ_FILE_BYTES);
  const sectionHeader = block.match(READ_SECTION_HEADER);

  if (bytesReceipt) {
    anchor.kind = "file-bytes";
    anchor.path = bytesReceipt[1].trim();
    anchor.bytes = {
      start: Number(bytesReceipt[2]),
      end: Number(bytesReceipt[3]),
      total: Number(bytesReceipt[4]),
    };
    anchor.sha256 = bytesReceipt[5];
    anchor.sha256Prefix = bytesReceipt[5].length < 64;
  } else if (linesReceipt) {
    anchor.kind = "file-lines";
    anchor.path = linesReceipt[1].trim();
    anchor.lines = { start: 0, end: 0, total: Number(linesReceipt[2]) };
    anchor.sha256 = linesReceipt[4];
    anchor.sha256Prefix = linesReceipt[4].length < 64;
  } else if (sectionHeader) {
    // A `## READ n/m:` section: the path is the tool's own declaration, while the
    // line numbers come from the numbered body the tool actually returned. The
    // section header alone does not say which range kind it is → `file-unknown`.
    anchor.kind = "file-unknown";
    anchor.path = sectionHeader[1].trim();
    if (declared) {
      anchor.sha256 = declared[1];
      anchor.sha256Prefix = declared[1].length < 64;
    }
  }

  // Numbered body lines give the range actually present, whatever the header said.
  const numbered = [...block.matchAll(NUMBERED_LINE)].map((match) => Number(match[1]));
  if (numbered.length) {
    const start = numbered[0];
    const end = numbered[numbered.length - 1];
    anchor.lines = { start, end, total: anchor.lines?.total ?? end };
  }

  return anchor;
}

/** Keys for one evicted block, derived by the EXISTING B0 key derivation. */
export function triggerKeysForBlock(id: string, text: string): string[] {
  // `triggerKeysFor` reads only `id` and `trigger`; see the module header.
  const carrier = { id, trigger: String(text || "") } as unknown as Capsule;
  const derived = triggerKeysFor(carrier);
  return derived.activationKeys.slice(0, MAX_TRIGGER_KEYS_PER_BLOCK);
}

function stableId(runKey: string, key: string, ordinal: number): string {
  return `${runKey}:${key}:${ordinal}`;
}

function evictionKey(eviction: { sourceId?: string; messageIndex: number }): string {
  return String(eviction.sourceId || `msg:${eviction.messageIndex}`);
}

/**
 * Build the cold index for one compaction pass. `evictions` is exactly what the
 * pass removed: whole messages dropped into the distilled middle, tool bodies
 * elided in place, and messages dropped by tool-pairing repair. One source is
 * never indexed twice — the reasons merge instead.
 */
export function buildColdIndex(evictions: ColdEviction[], opts: { runKey?: string } = {}): ColdIndex {
  const started = Date.now();
  const runKey = String(opts.runKey || "cold").replace(/[^A-Za-z0-9._:-]/g, "-").slice(0, 96) || "cold";

  // One pack per source. Later reasons merge rather than duplicate.
  const byMessage = new Map<string, ColdEviction & { reasons: Set<ColdEvictionReason> }>();
  for (const eviction of evictions) {
    const text = String(eviction.text ?? "");
    if (!text) continue;
    const key = evictionKey(eviction);
    const existing = byMessage.get(key);
    if (existing) {
      // Prefer the longest text for the pack body: an elided body plus the whole
      // message keep the SAME original text here, so this is a no-op in practice.
      if (text.length > existing.text.length) existing.text = text;
      existing.reasons.add(eviction.reason);
      continue;
    }
    byMessage.set(key, { ...eviction, text, reasons: new Set([eviction.reason]) });
  }

  const packs: ColdPack[] = [];
  const entries: ColdEntry[] = [];
  const postings = new Map<string, string[]>();
  let sha256Reads = 0;
  let anchoredReads = 0;

  const ordered = [...byMessage.entries()].sort(
    (a, b) => a[1].messageIndex - b[1].messageIndex || a[0].localeCompare(b[0]),
  );
  for (const [sourceKey, eviction] of ordered.slice(0, MAX_INDEXED_BLOCKS)) {
    const reasons = [...eviction.reasons].sort();
    const reason: ColdEvictionReason =
      reasons.length > 1 ? "evicted-and-elided" : (reasons[0] as ColdEvictionReason);
    const packId = `${runKey}:pack:${sourceKey}`;
    const packSha = sha256(eviction.text);
    sha256Reads += 1;
    const blocks = evidenceBlocks(String(eviction.tool || ""), eviction.text);
    const entryIds: string[] = [];
    blocks.forEach((block, ordinal) => {
      const id = stableId(runKey, sourceKey, ordinal);
      const anchor = anchorForBlock(block, {
        messageIndex: eviction.messageIndex,
        role: eviction.role,
        tool: eviction.tool,
      });
      if (anchor.path) anchoredReads += 1;
      const keys = triggerKeysForBlock(id, block);
      const entry: ColdEntry = {
        id,
        anchor,
        text: block,
        chars: block.length,
        bytes: Buffer.byteLength(block, "utf8"),
        firstLine: block.split(/\r?\n/, 1)[0]?.trim() || "",
        triggerKeys: keys,
        packId,
        packIndex: eviction.messageIndex,
        blockOrdinal: ordinal,
        reason,
      };
      entries.push(entry);
      entryIds.push(id);
      for (const key of keys) {
        const list = postings.get(key);
        if (list) list.push(id);
        else postings.set(key, [id]);
      }
    });
    packs.push({
      id: packId,
      sourceId: sourceKey,
      messageIndex: eviction.messageIndex,
      role: eviction.role,
      ...(eviction.tool ? { tool: eviction.tool } : {}),
      reason,
      chars: eviction.text.length,
      entryIds,
      text: eviction.text,
      contentSha256: packSha,
    });
  }

  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const textBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  const anchorTable = entries.map((entry) => ({
    id: entry.id,
    anchor: entry.anchor,
    chars: entry.chars,
    keys: entry.triggerKeys,
  }));
  const indexBytes = Buffer.byteLength(
    JSON.stringify({ postings: [...postings], anchors: anchorTable }),
    "utf8",
  );
  const cost: ColdIndexCost = {
    buildMs: Date.now() - started,
    blocks: entries.length,
    packs: packs.length,
    triggerKeys: postings.size,
    indexBytes,
    textBytes,
    sha256Reads,
    anchoredReads,
  };

  return assembleColdIndex({ runKey, packs, entries, postings, cost, source: "fresh" });
}

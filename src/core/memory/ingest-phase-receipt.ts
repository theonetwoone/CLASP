import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import type { ReasoningConfig } from "../kernel/contracts";

export type IngestPhaseName = "observations" | "anchors" | "audit" | "relations" | "chunk";
export type IngestPhaseState = "prepared" | "complete" | "needs-repair" | "uncertain";

/**
 * One chunk's durable identity inside the `chunk` phase.
 *
 * `address` is the corpus/chunk address the ingest already prints and reopens
 * (`ingest://<corpusHash16>#chunk=<n>`, the form `evidence_open` serves and a capsule
 * cites as its slice) — no second id scheme is introduced here. `inputHash` is sha256 of
 * the chunk text, so a repeated ingest answers "already processed" by hashing the bytes
 * it just cut — never by a filename, a byte size or a modification time.
 */
export interface IngestChunkReceiptEntry {
  /** `ingest://<corpusHash16>#chunk=<n>` — the ingest's own address for this chunk. */
  address: string;
  /** 1-based chunk number inside its corpus: the number the address fragments and the
   *  brief's `### CHUNK n/total` header print. */
  chunk: number;
  /** sha256 (hex) of the chunk text this entry was recorded for. */
  inputHash: string;
  /** Exact character range of the chunk in the source text. */
  chars: { start: number; end: number };
  /** Heading breadcrumb, when the chunk has one. */
  headingPath?: string[];
  /** Corpus the address was built from (full hash), so the slice stays reopenable. */
  corpusHash: string;
  /** When this chunk was processed at this address/hash. A skipped chunk keeps the
   *  original stamp: a preserved time is the evidence that it was not recomputed. */
  processedAt: string;
}

export interface IngestPhaseReceipt {
  sourceId: string;
  phase: IngestPhaseName;
  inputHashes: string[];
  implementationHash: string;
  outputRef?: string;
  state: IngestPhaseState;
  providerReceiptRef?: string;
  verified?: boolean;
  /**
   * `chunk` phase only: per-chunk identity, so a resumed or repeated ingest can tell
   * which chunks it already handled instead of researching the page again. A chunk
   * whose recorded `inputHash` equals the hash of the chunk just produced is already
   * processed; the hash decides, the address only says which chunk is meant.
   */
  chunks?: IngestChunkReceiptEntry[];
}

export const INGEST_PHASE_IMPLEMENTATION = "ingest-phase-v1";
export const INGEST_CHUNK_IMPLEMENTATION = "ingest-chunk-v1";

function phaseDir(root: string, runId: string, sourceId: string): string {
  return path.join(root, ".clasp", "runs", runId, "ingest-phases", sourceId.replace(/[^a-zA-Z0-9._-]/g, "_"));
}

export function ingestPhasePath(root: string, runId: string, sourceId: string, phase: IngestPhaseName): string {
  return path.join(phaseDir(root, runId, sourceId), `${phase}.json`);
}

export function writeIngestPhaseReceipt(
  root: string,
  runId: string,
  receipt: IngestPhaseReceipt,
  output?: unknown,
): IngestPhaseReceipt {
  const dir = phaseDir(root, runId, receipt.sourceId);
  fs.mkdirSync(dir, { recursive: true });
  let outputRef = receipt.outputRef;
  if (output !== undefined) {
    const body = JSON.stringify(output);
    const hash = crypto.createHash("sha256").update(body).digest("hex").slice(0, 24);
    const file = path.join(dir, `${receipt.phase}-${hash}.out.json`);
    fs.writeFileSync(file, body);
    outputRef = file;
  }
  const stored: IngestPhaseReceipt = { ...receipt, outputRef };
  fs.writeFileSync(ingestPhasePath(root, runId, receipt.sourceId, receipt.phase), JSON.stringify(stored, null, 2));
  return stored;
}

export function readIngestPhaseReceipt(
  root: string,
  runId: string,
  sourceId: string,
  phase: IngestPhaseName,
): IngestPhaseReceipt | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(ingestPhasePath(root, runId, sourceId, phase), "utf8")) as IngestPhaseReceipt;
    if (parsed?.phase !== phase) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export function loadIngestPhaseOutput<T>(receipt: IngestPhaseReceipt): T | undefined {
  if (!receipt.outputRef) return undefined;
  try {
    return JSON.parse(fs.readFileSync(receipt.outputRef, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export function completeCompatibleReceipt(
  receipt: IngestPhaseReceipt | undefined,
  implementationHash = INGEST_PHASE_IMPLEMENTATION,
): receipt is IngestPhaseReceipt {
  return !!receipt && receipt.state === "complete" && receipt.implementationHash === implementationHash;
}

/** Auxiliary ingest phases use the user's settings until they set an explicit policy. */
export function ingestPhaseReasoning(user: ReasoningConfig, _phase?: IngestPhaseName): ReasoningConfig {
  return user;
}

export function nextFailedIngestPhase(
  root: string,
  runId: string,
  sourceId: string,
  phases: IngestPhaseName[] = ["observations", "anchors", "audit", "relations"],
): IngestPhaseName | undefined {
  for (const phase of phases) {
    const receipt = readIngestPhaseReceipt(root, runId, sourceId, phase);
    if (!completeCompatibleReceipt(receipt)) return phase;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Chunk phase — per-chunk ingest receipts
//
// The storage plan behind this phase: a receipt should carry per-chunk identity so
// "a failed citation repair must not require researching the page again". Without it
// a resumed or repeated ingest cannot tell which chunks it already handled, so it
// redoes all of them; with it, a chunk is answered from recorded bytes.
// ---------------------------------------------------------------------------

/** sha256 of the chunk text — the identity a chunk receipt answers "already processed" with. */
export function chunkInputHash(text: string): string {
  return crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

/**
 * The whole "already processed" rule, in one place: the recorded hash must equal this
 * chunk's hash.
 *
 * A record that is absent, sits in an unusable receipt, or is too short to be a sha256
 * contributes no hash — and an empty hash is never equal to a real one, so an answer
 * that cannot be justified falls back to PROCESSING rather than to a silent skip. This
 * is the comparison `prototype/chunk-receipt-revert.cjs` mutates; ignoring it makes
 * every chunk look already processed.
 */
export function chunkHashMatches(recordedHash: string | undefined, chunkHash: string): boolean {
  const recorded = String(recordedHash || "").trim().toLowerCase();
  return recorded.length >= 16 && recorded === chunkHash;
}

export type IngestChunkReceiptState = "absent" | "usable" | "unusable";

export interface IngestChunkReceiptReading {
  /** "absent" — nothing recorded yet; "usable" — an index we can answer from;
   *  "unusable" — a receipt exists but cannot be trusted, so nothing may be skipped. */
  state: IngestChunkReceiptState;
  /** Why the retained receipt cannot be trusted (present whenever state is "unusable"). */
  reason?: string;
  entries: IngestChunkReceiptEntry[];
  receipt?: IngestPhaseReceipt;
}

/** Chunk addresses are the ingest's own `ingest://<corpusHash>#chunk=<n>` form. */
const CHUNK_ADDRESS_RE = /^ingest:\/\/[0-9a-f]{16,64}#chunk=(\d+)$/i;
const CHUNK_HASH_RE = /^[0-9a-f]{16,64}$/;

function readChunkEntry(value: unknown, index: number): { entry?: IngestChunkReceiptEntry; reason?: string } {
  const where = `chunk[${index}]`;
  if (!value || typeof value !== "object" || Array.isArray(value)) return { reason: `${where} is not an entry object` };
  const raw = value as Record<string, unknown>;
  const address = typeof raw.address === "string" ? raw.address.trim() : "";
  const addressMatch = CHUNK_ADDRESS_RE.exec(address);
  if (!addressMatch) {
    return { reason: `${where} carries no usable chunk address (${JSON.stringify(raw.address ?? null)})` };
  }
  const chunk = Number(raw.chunk);
  if (!Number.isInteger(chunk) || chunk < 1) return { reason: `${where} (${address}) has no 1-based chunk number` };
  if (Number(addressMatch[1]) !== chunk) {
    return { reason: `${where} address ${address} disagrees with its recorded chunk number ${chunk}` };
  }
  const inputHash = typeof raw.inputHash === "string" ? raw.inputHash.trim().toLowerCase() : "";
  if (!CHUNK_HASH_RE.test(inputHash)) {
    return { reason: `${where} (${address}) has no usable inputHash (${JSON.stringify(raw.inputHash ?? null)})` };
  }
  const chars = (raw.chars && typeof raw.chars === "object" ? raw.chars : undefined) as
    | { start?: unknown; end?: unknown }
    | undefined;
  const start = Number(chars?.start);
  const end = Number(chars?.end);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
    return { reason: `${where} (${address}) has no usable character range` };
  }
  let headingPath: string[] | undefined;
  if (raw.headingPath !== undefined) {
    if (!Array.isArray(raw.headingPath) || !raw.headingPath.every((item) => typeof item === "string")) {
      return { reason: `${where} (${address}) has a malformed headingPath` };
    }
    headingPath = raw.headingPath.length ? raw.headingPath.map(String) : undefined;
  }
  const corpusHash = typeof raw.corpusHash === "string" ? raw.corpusHash.trim().toLowerCase() : "";
  if (!CHUNK_HASH_RE.test(corpusHash)) {
    return { reason: `${where} (${address}) has no usable corpusHash` };
  }
  const addressHash = address.replace(/^ingest:\/\//i, "").split("#")[0].toLowerCase();
  if (!corpusHash.startsWith(addressHash) && !addressHash.startsWith(corpusHash.slice(0, addressHash.length))) {
    return { reason: `${where} address ${address} does not belong to corpus ${corpusHash.slice(0, 16)}` };
  }
  const processedAt = typeof raw.processedAt === "string" ? raw.processedAt.trim() : "";
  if (!processedAt) return { reason: `${where} (${address}) records no processedAt` };
  return {
    entry: {
      address,
      chunk,
      inputHash,
      chars: { start, end },
      ...(headingPath ? { headingPath } : {}),
      corpusHash,
      processedAt,
    },
  };
}

/**
 * Read the chunk phase receipt, distinguishing "nothing recorded yet" from "a receipt
 * is there but cannot be trusted".
 *
 * The existing `readIngestPhaseReceipt` answers `undefined` for both a missing file and
 * an unparseable one; for a phase whose answer decides whether work is skipped, that
 * conflation is exactly the silent fallback we must not have. A malformed entry, a
 * contradictory address, or two different hashes for the same chunk make the whole
 * receipt unusable: the caller then processes every chunk and says why.
 */
export function readChunkPhaseReceipt(root: string, runId: string, sourceId: string): IngestChunkReceiptReading {
  const file = ingestPhasePath(root, runId, sourceId, "chunk");
  if (!fs.existsSync(file)) return { state: "absent", entries: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return {
      state: "unusable",
      reason: `${file} is unreadable (${error instanceof Error ? error.message : String(error)})`,
      entries: [],
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { state: "unusable", reason: `${file} is not a receipt object`, entries: [] };
  }
  const receipt = parsed as IngestPhaseReceipt;
  if (receipt.phase !== "chunk") {
    return { state: "unusable", reason: `${file} declares phase ${JSON.stringify(receipt.phase ?? null)}`, entries: [] };
  }
  if (!Array.isArray(receipt.chunks)) {
    return { state: "unusable", reason: `${file} holds no chunk list`, entries: [] };
  }
  const entries: IngestChunkReceiptEntry[] = [];
  const hashByChunk = new Map<number, string>();
  const hashByAddress = new Map<string, string>();
  for (let index = 0; index < receipt.chunks.length; index += 1) {
    const read = readChunkEntry(receipt.chunks[index], index);
    if (!read.entry) {
      return { state: "unusable", reason: read.reason || `chunk[${index}] is malformed`, entries: [] };
    }
    const entry = read.entry;
    const priorChunk = hashByChunk.get(entry.chunk);
    if (priorChunk && priorChunk !== entry.inputHash) {
      return { state: "unusable", reason: `${file} holds two different inputHashes for chunk ${entry.chunk}`, entries: [] };
    }
    const priorAddress = hashByAddress.get(entry.address);
    if (priorAddress && priorAddress !== entry.inputHash) {
      return { state: "unusable", reason: `${file} holds two different inputHashes for ${entry.address}`, entries: [] };
    }
    hashByChunk.set(entry.chunk, entry.inputHash);
    hashByAddress.set(entry.address, entry.inputHash);
    entries.push(entry);
  }
  return { state: "usable", entries, receipt };
}

export interface IngestChunkVerdict {
  entry: IngestChunkReceiptEntry;
  /** True only when a recorded hash equals this chunk's hash. */
  alreadyProcessed: boolean;
  /** "address" when the exact recorded address matched; "position" when the same chunk
   *  number in the same source now holds the same text (the corpus was edited elsewhere,
   *  so its hash — and every address under it — moved on). */
  matchedBy?: "address" | "position";
  /** The record that answered, so a skip keeps the original entry untouched. */
  matched?: IngestChunkReceiptEntry;
}

/**
 * Locate the record that claims this chunk, then let the hash decide.
 *
 * A missing record contributes no hash, and `chunkHashMatches("" , hash)` is false, so
 * an absent or unusable receipt means "process it", never "skip it".
 */
export function classifyChunkAgainstReceipt(
  prior: IngestChunkReceiptReading,
  entry: IngestChunkReceiptEntry,
): IngestChunkVerdict {
  const usable = prior.state === "usable";
  const byAddress = usable ? prior.entries.find((item) => item.address === entry.address) : undefined;
  const byPosition = usable ? prior.entries.find((item) => item.chunk === entry.chunk) : undefined;
  const matched = byAddress ?? byPosition;
  if (!chunkHashMatches(matched?.inputHash, entry.inputHash)) {
    return { entry, alreadyProcessed: false, ...(matched ? { matched } : {}) };
  }
  return { entry, alreadyProcessed: true, matchedBy: byAddress ? "address" : "position", matched };
}

export interface IngestChunkPassPlan {
  /** How the retained receipt read before this pass. */
  priorReceipt: IngestChunkReceiptState;
  /** Why nothing could be skipped, when the receipt was unusable. */
  priorReason?: string;
  verdicts: IngestChunkVerdict[];
  /** Prior entries this pass did not revisit — kept in the receipt untouched. */
  kept: IngestChunkReceiptEntry[];
  recorded: number;
  skipped: number;
  processed: number;
  /** "complete" once every chunk 1..totalChunks of this source is recorded. */
  state: IngestPhaseState;
  /** One honest line: the split, and why nothing could be skipped when that happened. */
  summary: string;
}

/**
 * Decide, per chunk, whether this pass has to process it — and say the split out loud.
 *
 * The counts are the report: `recorded` is what this pass produced, `skipped` is what a
 * usable receipt already held under the same hash, `processed` is the rest. Nothing is
 * skipped silently, and an unusable receipt is named instead of quietly skipping all.
 */
export function planChunkPhasePass(
  prior: IngestChunkReceiptReading,
  entries: IngestChunkReceiptEntry[],
  totalChunks = 0,
): IngestChunkPassPlan {
  const verdicts = entries.map((entry) => classifyChunkAgainstReceipt(prior, entry));
  const skipped = verdicts.filter((verdict) => verdict.alreadyProcessed).length;
  const processed = verdicts.length - skipped;
  const revisited = new Set(verdicts.map((verdict) => verdict.entry.chunk));
  const kept = prior.state === "usable" ? prior.entries.filter((item) => !revisited.has(item.chunk)) : [];
  const split =
    `recorded ${verdicts.length} chunk(s) · ` +
    `skipped as already processed ${skipped} · ` +
    `processed ${processed}`;
  const held = kept.length + verdicts.length;
  const summary =
    prior.state === "unusable"
      ? `chunk receipt: ${split} · receipt UNUSABLE — ${prior.reason}; nothing could be skipped, every chunk of this pass was processed`
      : `chunk receipt: ${split} · receipt ${prior.state}, now holds ${held} chunk(s)`;
  const positions = new Set<number>([
    ...kept.map((item) => item.chunk),
    ...verdicts.map((verdict) => verdict.entry.chunk),
  ]);
  let complete = totalChunks > 0;
  for (let index = 1; index <= totalChunks; index += 1) {
    if (!positions.has(index)) {
      complete = false;
      break;
    }
  }
  return {
    priorReceipt: prior.state,
    ...(prior.reason ? { priorReason: prior.reason } : {}),
    verdicts,
    kept,
    recorded: verdicts.length,
    skipped,
    processed,
    state: complete ? "complete" : "prepared",
    summary,
  };
}

/**
 * Persist the chunk phase.
 *
 * A skipped chunk keeps the entry it was recorded with — same address, same
 * `processedAt` — because that is where and when the work actually happened; only a
 * processed chunk is stamped again. Entries for chunks this pass did not revisit stay in
 * the receipt, so a source accumulates its per-chunk identity across passes.
 */
export function writeChunkPhaseReceipt(
  root: string,
  runId: string,
  sourceId: string,
  plan: IngestChunkPassPlan,
): IngestPhaseReceipt {
  const now = new Date().toISOString();
  const entries: IngestChunkReceiptEntry[] = [
    ...plan.kept,
    ...plan.verdicts.map((verdict) =>
      verdict.alreadyProcessed && verdict.matched
        ? verdict.matched
        : { ...verdict.entry, processedAt: now },
    ),
  ].sort((a, b) => (a.chunk - b.chunk) || a.address.localeCompare(b.address));
  return writeIngestPhaseReceipt(root, runId, {
    sourceId,
    phase: "chunk",
    inputHashes: entries.map((entry) => entry.inputHash),
    implementationHash: INGEST_CHUNK_IMPLEMENTATION,
    state: plan.state,
    // Unlike the model phases, this receipt's claim about a chunk is a hash of the bytes
    // it was cut from and was checked before it was written: nothing here needs a second
    // reader, so it is verified by construction.
    verified: true,
    chunks: entries,
  });
}


import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import type {
  CapsuleBandEdge,
  CapsuleSourceEvidence,
  CapsuleSourceMap,
} from "./reconstruction";

type StoredSourceMap = {
  schemaVersion: 1;
  sourceHash: string;
  sourceLabel: string;
  updatedAt: string;
  sourceMap: CapsuleSourceMap;
};

export interface RunSourceHandle {
  handle: string;
  sourceHash: string;
  sourceLabel: string;
  sourceMap: CapsuleSourceMap;
  updatedAt: string;
}

const BANDS = new Set(["B0", "B1", "B2", "B3", "E"]);
const RELATIONS = new Set(["activates", "explains", "executes", "recovers", "grounds", "constrains"]);

function safeRunId(runId: string): string {
  return String(runId || "run").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "run";
}

function ledgerPath(root: string, runId: string): string {
  return path.join(root, ".clasp", "runs", safeRunId(runId), "ingest-source-maps.json");
}

function projectLedgerPath(root: string): string {
  return path.join(root, ".clasp", "ingest-source-maps.json");
}

function recordDir(root: string, runId?: string): string {
  return runId
    ? path.join(root, ".clasp", "runs", safeRunId(runId), "ingest-source-maps")
    : path.join(root, ".clasp", "ingest-source-maps");
}

function recordPath(root: string, sourceHash: string, runId?: string): string {
  const key = String(sourceHash || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 180) || "unknown";
  return path.join(recordDir(root, runId), `${key}.json`);
}

function evidenceFrom(value: unknown): CapsuleSourceEvidence[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry, index) => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    const excerpt = String(item.excerpt ?? item.quote ?? item.text ?? item.content ?? "").trim();
    if (!excerpt) return [];
    return [{
      id: String(item.id ?? item.key ?? `S${index + 1}`),
      section: String(item.section ?? item.heading ?? item.label ?? `section ${index + 1}`),
      excerpt,
      ...(String(item.sourceRef ?? item.source ?? item.url ?? "").trim()
        ? { sourceRef: String(item.sourceRef ?? item.source ?? item.url).trim() }
        : {}),
    }];
  });
}

function edgesFrom(value: unknown): CapsuleBandEdge[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    const from = String(item.from ?? "");
    const to = String(item.to ?? "");
    const relation = String(item.relation ?? item.relationship ?? "");
    const statement = String(item.statement ?? item.reason ?? item.description ?? "").trim();
    if (!BANDS.has(from) || !BANDS.has(to) || !RELATIONS.has(relation) || !statement) return [];
    return [{ from, to, relation, statement } as CapsuleBandEdge];
  });
}

/** Accept common model aliases, but retain only typed source evidence and band edges. */
export function normalizeCapsuleSourceMap(value: unknown): CapsuleSourceMap | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const item = value as Record<string, unknown>;
  const evidence = evidenceFrom(
    item.evidence ?? item.evidenceLedger ?? item.evidence_ledger ?? item.ledger ?? item.sources,
  );
  const edges = edgesFrom(item.edges ?? item.bandEdges ?? item.relationships);
  return evidence.length ? { evidence, edges } : undefined;
}

function mergeMaps(a: CapsuleSourceMap | undefined, b: CapsuleSourceMap): CapsuleSourceMap {
  const evidence = [...(a?.evidence || []), ...b.evidence];
  const seenContent = new Set<string>();
  const usedIds = new Map<string, string>();
  const deduped = evidence.flatMap((entry) => {
    const key = `${entry.sourceRef || ""}\u0000${entry.section}\u0000${entry.excerpt}`;
    if (seenContent.has(key)) return [];
    seenContent.add(key);
    let id = String(entry.id || "").trim();
    if (!id || (usedIds.has(id) && usedIds.get(id) !== key)) {
      id = `E_${crypto.createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
    }
    usedIds.set(id, key);
    return [{ ...entry, id }];
  });
  const edges = [...(a?.edges || []), ...b.edges];
  return { evidence: deduped, edges };
}

function readLedgerFile(file: string): StoredSourceMap[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed as StoredSourceMap[];
  } catch {
    return [];
  }
}

function writeLedgerFile(file: string, records: StoredSourceMap[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(records, null, 2)}\n`, "utf8");
}

function readRecordFile(file: string): StoredSourceMap | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as StoredSourceMap;
    return value?.schemaVersion === 1 && value.sourceHash ? value : undefined;
  } catch { return undefined; }
}

function writeRecordFile(file: string, record: StoredSourceMap): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

function listRecordFiles(root: string, runId?: string): StoredSourceMap[] {
  const directory = recordDir(root, runId);
  try {
    return fs.readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .flatMap((entry) => {
        const value = readRecordFile(path.join(directory, entry.name));
        return value ? [value] : [];
      });
  } catch { return []; }
}

function upsertRecord(
  records: StoredSourceMap[],
  opts: {
    sourceHash: string;
    sourceLabel: string;
    sourceMap: CapsuleSourceMap;
  },
): StoredSourceMap {
  const prior = records.find((entry) => entry.sourceHash === opts.sourceHash);
  return {
    schemaVersion: 1,
    sourceHash: opts.sourceHash,
    sourceLabel: opts.sourceLabel || prior?.sourceLabel || "ingested source",
    updatedAt: new Date().toISOString(),
    sourceMap: mergeMaps(prior?.sourceMap, opts.sourceMap),
  };
}

function toHandle(hit: StoredSourceMap): RunSourceHandle | undefined {
  const sourceMap = normalizeCapsuleSourceMap(hit.sourceMap);
  if (!sourceMap) return undefined;
  return {
    handle: `ingest://${hit.sourceHash}`,
    sourceHash: hit.sourceHash,
    sourceLabel: hit.sourceLabel,
    sourceMap,
    updatedAt: hit.updatedAt,
  };
}

function findInRecords(
  records: StoredSourceMap[],
  handleOrHash?: string,
): StoredSourceMap | undefined {
  const key = String(handleOrHash || "").replace(/^ingest:\/\//, "").trim();
  if (key) return records.find((entry) => entry.sourceHash === key);
  return [...records].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
}

export function recordRunSourceMap(opts: {
  root: string;
  runId: string;
  sourceHash: string;
  sourceLabel: string;
  sourceMap: CapsuleSourceMap;
}): RunSourceHandle {
  // Versioned per-source records remove the old 16-run/64-project eviction.
  // Legacy array ledgers stay readable, but new jobs paginate naturally on
  // disk and no source disappears merely because a later source was added.
  const priorRun = readRecordFile(recordPath(opts.root, opts.sourceHash, opts.runId))
    || readLedgerFile(ledgerPath(opts.root, opts.runId)).find(item => item.sourceHash === opts.sourceHash);
  const runRecords = priorRun ? [priorRun] : [];
  const next = upsertRecord(runRecords, opts);
  writeRecordFile(recordPath(opts.root, opts.sourceHash, opts.runId), next);

  // Project index so a later run can resolve the same ingest handle.
  const priorProject = readRecordFile(recordPath(opts.root, opts.sourceHash))
    || readLedgerFile(projectLedgerPath(opts.root)).find(item => item.sourceHash === opts.sourceHash);
  const projectRecords = priorProject ? [priorProject] : [];
  const projectNext = upsertRecord(projectRecords, {
    sourceHash: opts.sourceHash,
    sourceLabel: opts.sourceLabel,
    sourceMap: next.sourceMap,
  });
  writeRecordFile(recordPath(opts.root, opts.sourceHash), projectNext);
  const projectLedger = readLedgerFile(projectLedgerPath(opts.root));
  writeLedgerFile(projectLedgerPath(opts.root), [
    ...projectLedger.filter((item) => item.sourceHash !== projectNext.sourceHash),
    projectNext,
  ]);

  return {
    handle: `ingest://${opts.sourceHash}`,
    sourceHash: opts.sourceHash,
    sourceLabel: opts.sourceLabel,
    sourceMap: next.sourceMap,
    updatedAt: next.updatedAt,
  };
}

export function resolveRunSourceHandle(
  root: string,
  runId: string,
  handleOrHash?: string,
): RunSourceHandle | undefined {
  const key = String(handleOrHash || "").replace(/^ingest:\/\//, "").trim();
  const directRun = key ? readRecordFile(recordPath(root, key, runId)) : undefined;
  const fromRun = directRun || findInRecords([
    ...listRecordFiles(root, runId),
    ...readLedgerFile(ledgerPath(root, runId)),
  ], handleOrHash);
  if (fromRun) {
    const handle = toHandle(fromRun);
    if (handle) return handle;
  }
  const directProject = key ? readRecordFile(recordPath(root, key)) : undefined;
  const fromProject = directProject || findInRecords([
    ...listRecordFiles(root),
    ...readLedgerFile(projectLedgerPath(root)),
  ], handleOrHash);
  if (fromProject) return toHandle(fromProject);
  return undefined;
}

/** Resolve only evidence recorded by the current run. Project history remains
 * available to explicit history/import paths but cannot silently seed a new
 * ingest proposal. */
export function resolveCurrentRunSourceHandle(
  root: string,
  runId: string,
  handleOrHash: string,
): RunSourceHandle | undefined {
  const key = String(handleOrHash || "").trim();
  if (!key) return undefined;
  const hash = key.replace(/^ingest:\/\//, "");
  const hit = readRecordFile(recordPath(root, hash, runId)) || findInRecords([
    ...listRecordFiles(root, runId),
    ...readLedgerFile(ledgerPath(root, runId)),
  ], key);
  return hit ? toHandle(hit) : undefined;
}

// Return retained sources newest first, including entries without a caller-supplied source hash.
export function currentRunSourceHandles(root: string, runId: string): RunSourceHandle[] {
  const seen = new Map<string, RunSourceHandle>();
  for (const record of [
    ...listRecordFiles(root, runId),
    ...readLedgerFile(ledgerPath(root, runId)),
  ]) {
    if (!record?.sourceHash || seen.has(record.sourceHash)) continue;
    const handle = toHandle(record);
    if (handle) seen.set(record.sourceHash, handle);
  }
  return [...seen.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * Resolve a source by hash PREFIX against the project record store.
 *
 * Addresses printed to a model are shortened to 16 characters (`ingest://<16 hex>`,
 * the same form the chunk corpus resolves by prefix), so a resolver that only
 * accepted full hashes would answer "not retained" for an address it had just
 * handed out. Matching is prefix-only on the recorded hash, never fuzzy.
 */
export function resolveProjectSourceHandleByPrefix(
  root: string,
  hashPrefix: string,
): RunSourceHandle | undefined {
  const prefix = String(hashPrefix || "").replace(/^ingest:\/\//, "").replace(/[^a-f0-9]/gi, "").toLowerCase();
  if (!prefix) return undefined;
  const direct = readRecordFile(recordPath(root, prefix));
  if (direct) {
    const handle = toHandle(direct);
    if (handle) return handle;
  }
  try {
    const directory = recordDir(root);
    const match = fs.readdirSync(directory)
      .filter((name) => name.endsWith(".json") && name.toLowerCase().startsWith(prefix))
      .sort()[0];
    if (match) {
      const record = readRecordFile(path.join(directory, match));
      const handle = record ? toHandle(record) : undefined;
      if (handle) return handle;
    }
  } catch {
    /* fall through to the legacy ledger */
  }
  const fromLedger = readLedgerFile(projectLedgerPath(root))
    .filter((entry) => String(entry.sourceHash || "").toLowerCase().startsWith(prefix))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  return fromLedger ? toHandle(fromLedger) : undefined;
}

export function readRunSourceMap(
  root: string,
  runId: string,
  sourceHash: string,
): CapsuleSourceMap | undefined {
  return resolveRunSourceHandle(root, runId, sourceHash)?.sourceMap;
}

export function mergeCapsuleSourceMaps(
  retained: CapsuleSourceMap | undefined,
  supplied: CapsuleSourceMap | undefined,
): CapsuleSourceMap | undefined {
  if (!retained) return supplied;
  if (!supplied) return retained;
  return mergeMaps(retained, supplied);
}

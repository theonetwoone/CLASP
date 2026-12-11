/**
 * WARM tier, shared property — ONE summary artifact serving several consumers.
 *
 * The warm half of compaction already exists: `deterministicCapsules` /
 * `renderEphemeralCapsules` in `agent/compaction.ts` distil the middle into
 * capsules and render them back. What it lacked is the property the spec asks for
 * (`docs/harness-deepseek-architecture-spec.md` §2): the compressed copy is "one
 * artifact servicing several tasks/phases, written once". Today every compaction
 * pass renders its own envelope, so two phases of the same run hold two summaries
 * of the same state that can drift apart.
 *
 * A store keyed by the run identity fixes that without touching the capsule path:
 * the FIRST publisher of a key writes the artifact, every later publisher with the
 * same key and the same bytes REUSES that exact artifact (byte-identical, because
 * it is the same string), and a genuinely different summary bumps the revision and
 * is recorded as a write rather than silently replacing the shared copy.
 */
import { createHash } from "crypto";

const MAX_CONSUMERS = 32;

export interface SharedWarmKeyParts {
  /** Stable run/phase container id. */
  runKey?: string;
  /** Current task or phase name. */
  task?: string;
  /** Source identity when the run is bound to one source. */
  sourceHash?: string;
}

/** Deterministic key for a shared warm artifact. Same parts → same key. */
export function warmSummaryKey(parts: SharedWarmKeyParts): string {
  const material = [parts.runKey ?? "", parts.task ?? "", parts.sourceHash ?? ""].join("|");
  return `warm:${createHash("sha256").update(material, "utf8").digest("hex").slice(0, 24)}`;
}

export interface SharedWarmEntry {
  key: string;
  /** sha256 of `artifact` — the shared copy's revision. */
  revision: string;
  artifact: string;
  /** Times this key was (re)written with different bytes. */
  writes: number;
  /** Times a publisher reused the existing bytes. */
  reuses: number;
  /** Consumers that read this artifact, in first-seen order. */
  consumers: string[];
  firstConsumer: string;
}

export interface SharedWarmStore {
  entries: Map<string, SharedWarmEntry>;
}

export function createSharedWarmStore(): SharedWarmStore {
  return { entries: new Map<string, SharedWarmEntry>() };
}

export interface PublishResult {
  entry: SharedWarmEntry;
  reused: boolean;
  /** The artifact a consumer must use: the shared copy. */
  artifact: string;
}

function revisionOf(artifact: string): string {
  return createHash("sha256").update(String(artifact), "utf8").digest("hex");
}

/**
 * Publish (or reuse) the shared warm artifact for `key`.
 *
 * `reused: true` means another consumer already wrote these exact bytes, so this
 * call must use the RETURNED `artifact` (identical to the supplied one) and the
 * store keeps one copy for every consumer of the key.
 */
export function publishSharedWarmSummary(
  store: SharedWarmStore,
  input: { key: string; artifact: string; consumer: string },
): PublishResult {
  const key = String(input.key || "");
  const artifact = String(input.artifact ?? "");
  const consumer = String(input.consumer || "unknown");
  const revision = revisionOf(artifact);
  const existing = store.entries.get(key);

  if (existing && existing.revision === revision) {
    existing.reuses += 1;
    if (!existing.consumers.includes(consumer) && existing.consumers.length < MAX_CONSUMERS) {
      existing.consumers.push(consumer);
    }
    return { entry: existing, reused: true, artifact: existing.artifact };
  }

  if (existing) {
    existing.revision = revision;
    existing.artifact = artifact;
    existing.writes += 1;
    if (!existing.consumers.includes(consumer) && existing.consumers.length < MAX_CONSUMERS) {
      existing.consumers.push(consumer);
    }
    return { entry: existing, reused: false, artifact: existing.artifact };
  }

  const entry: SharedWarmEntry = {
    key,
    revision,
    artifact,
    writes: 1,
    reuses: 0,
    consumers: [consumer],
    firstConsumer: consumer,
  };
  store.entries.set(key, entry);
  return { entry, reused: false, artifact: entry.artifact };
}

export interface SharedWarmReceipt {
  key: string;
  revision: string;
  artifactChars: number;
  writes: number;
  reuses: number;
  consumers: string[];
  /** One artifact for N consumers is the shared property; N artifacts is not. */
  shared: boolean;
}

export function sharedWarmReceipt(store: SharedWarmStore, key: string): SharedWarmReceipt | undefined {
  const entry = store.entries.get(String(key || ""));
  if (!entry) return undefined;
  return {
    key: entry.key,
    revision: entry.revision,
    artifactChars: entry.artifact.length,
    writes: entry.writes,
    reuses: entry.reuses,
    consumers: [...entry.consumers],
    shared: entry.reuses > 0 && entry.writes === 1,
  };
}

/**
 * GGUF architecture facts, read from the file itself.
 *
 * Everything downstream that picks `-c`, `-ngl` or a KV cache type used to be
 * inferred from the model's *filename* (see parseGgufArchitecture in
 * local-models.ts). That is how a 27B hybrid model with a native 262144 context
 * ended up being offered `-c 24576`, and why its KV cache was estimated for 65
 * full-attention layers when only every fourth layer keeps one — a ~7x
 * over-estimate that made long context look unaffordable on hardware that can
 * actually run it.
 *
 * This module measures instead: it reads the GGUF header and reports what the
 * model really is. Any failure returns null so callers fall back to the old
 * heuristic rather than refusing to start.
 */

import * as fs from "fs";

/** Bytes per stored element for llama.cpp `--cache-type-k/-v` values. */
export const KV_CACHE_BYTES_PER_ELEMENT: Record<string, number> = {
  f32: 4,
  f16: 2,
  bf16: 2,
  q8_0: 1.0625, // 8 bits + one f16 scale per 32 values
  q5_1: 0.75,
  q5_0: 0.6875,
  q4_1: 0.625,
  q4_0: 0.5625, // 4 bits + one f16 scale per 32 values
  iq4_nl: 0.5625,
};

/**
 * Never plan a local context below this. The models this harness is used with
 * carry long agent transcripts, and a smaller window turns every run into
 * compaction churn; the floor is only lowered when the model itself cannot
 * hold it (see contextFloorFor).
 */
export const LLAMA_CONTEXT_FLOOR = 131_072;

export interface GgufArchitecture {
  /** e.g. "qwen35" */
  architecture: string;
  blockCount: number;
  /** The model's own maximum, e.g. 262144. */
  contextLength: number;
  /** 1 = every layer is full attention; 4 = one in four (hybrid SSM). */
  fullAttentionInterval: number;
  headCountKv: number;
  keyLength: number;
  valueLength: number;
  /** True when the model carries SSM / linear-attention layers. */
  hybrid: boolean;
  /** Keys actually observed, for evidence in tests and diagnostics. */
  observed: string[];
}

const HEAD_BYTES = 16 * 1024 * 1024; // metadata lives at the head

/** Sequential reader over the GGUF header with hard bounds. */
class HeaderReader {
  private pos = 24;
  constructor(private readonly buf: Buffer) {}

  private need(n: number): void {
    if (this.pos + n > this.buf.length) throw new Error("gguf metadata out of range");
  }
  u8(): number { this.need(1); return this.buf.readUInt8(this.pos++); }
  i8(): number { this.need(1); return this.buf.readInt8(this.pos++); }
  u16(): number { this.need(2); const v = this.buf.readUInt16LE(this.pos); this.pos += 2; return v; }
  i16(): number { this.need(2); const v = this.buf.readInt16LE(this.pos); this.pos += 2; return v; }
  u32(): number { this.need(4); const v = this.buf.readUInt32LE(this.pos); this.pos += 4; return v; }
  i32(): number { this.need(4); const v = this.buf.readInt32LE(this.pos); this.pos += 4; return v; }
  f32(): number { this.need(4); const v = this.buf.readFloatLE(this.pos); this.pos += 4; return v; }
  f64(): number { this.need(8); const v = this.buf.readDoubleLE(this.pos); this.pos += 8; return v; }
  u64(): number { this.need(8); const v = Number(this.buf.readBigUInt64LE(this.pos)); this.pos += 8; return v; }
  i64(): number { this.need(8); const v = Number(this.buf.readBigInt64LE(this.pos)); this.pos += 8; return v; }
  str(): string { const n = this.u64(); this.need(n); const s = this.buf.toString("utf8", this.pos, this.pos + n); this.pos += n; return s; }

  value(type: number, depth = 0): unknown {
    switch (type) {
      case 0: return this.u8();
      case 1: return this.i8();
      case 2: return this.u16();
      case 3: return this.i16();
      case 4: return this.u32();
      case 5: return this.i32();
      case 6: return this.f32();
      case 7: return this.u8() !== 0;
      case 8: return this.str();
      case 9: {
        const inner = this.u32();
        const count = this.u64();
        // Only scalars and strings are interesting here; skip the rest whole.
        if (depth > 0) {
          for (let i = 0; i < count; i += 1) this.value(inner, depth + 1);
          return undefined;
        }
        const out: unknown[] = [];
        for (let i = 0; i < count; i += 1) out.push(this.value(inner, depth + 1));
        return out;
      }
      case 10: return this.u64();
      case 11: return this.i64();
      case 12: return this.f64();
      default: throw new Error(`gguf value type ${type} unknown`);
    }
  }
}

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

/** Read architecture facts from a GGUF. Null when it cannot be read. */
export function readGgufArchitecture(filePath: string): GgufArchitecture | null {
  let buf: Buffer;
  try {
    const size = fs.statSync(filePath).size;
    const n = Math.min(size, HEAD_BYTES);
    const fd = fs.openSync(filePath, "r");
    try {
      buf = Buffer.alloc(n);
      fs.readSync(fd, buf, 0, n, 0);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  if (buf.length < 24 || buf.toString("utf8", 0, 4) !== "GGUF") return null;

  const kvCount = Number(buf.readBigUInt64LE(16));
  const reader = new HeaderReader(buf);
  const meta = new Map<string, unknown>();
  try {
    for (let i = 0; i < kvCount; i += 1) {
      const key = reader.str();
      const type = reader.u32();
      meta.set(key, reader.value(type));
    }
  } catch {
    // Partial metadata is still useful; require the essentials below.
  }

  const architecture = String(meta.get("general.architecture") ?? "").trim();
  const pick = (suffix: string): number | undefined => {
    const direct = num(meta.get(`${architecture}.${suffix}`));
    if (direct !== undefined) return direct;
    for (const [key, value] of meta) {
      // Some converters write `general.*` or an older prefix; accept any
      // single architecture namespace rather than the exact string.
      if (key.endsWith(`.${suffix}`)) {
        const n = num(value);
        if (n !== undefined) return n;
      }
    }
    return undefined;
  };

  const blockCount = pick("block_count");
  const headCountKv = pick("attention.head_count_kv");
  const keyLength = pick("attention.key_length");
  if (blockCount === undefined || headCountKv === undefined || keyLength === undefined) {
    return null;
  }

  const intervalRaw = pick("full_attention_interval");
  const fullAttentionInterval =
    intervalRaw !== undefined && intervalRaw >= 1 ? Math.floor(intervalRaw) : 1;
  const ssmStateSize = pick("ssm.state_size");
  const ssmInner = pick("ssm.inner_size");

  const observed: string[] = [];
  for (const key of meta.keys()) {
    if (/block_count|context_length|head_count|key_length|value_length|full_attention_interval|ssm\./.test(key)) {
      observed.push(key);
    }
  }

  return {
    architecture,
    blockCount,
    contextLength: pick("context_length") ?? 0,
    fullAttentionInterval,
    headCountKv,
    keyLength,
    valueLength: pick("attention.value_length") ?? keyLength,
    hybrid: fullAttentionInterval > 1 || ssmStateSize !== undefined || ssmInner !== undefined,
    observed: observed.sort(),
  };
}

/** How many layers actually keep a KV cache. */
export function fullAttentionLayerCount(a: GgufArchitecture): number {
  const interval = Math.max(1, Math.floor(a.fullAttentionInterval) || 1);
  return Math.max(1, Math.ceil(a.blockCount / interval));
}

/** Bytes of KV per token, from the model's own head geometry. */
export function kvBytesPerToken(a: GgufArchitecture, cacheType: string): number | null {
  const bpe = KV_CACHE_BYTES_PER_ELEMENT[String(cacheType || "").toLowerCase()];
  if (bpe === undefined) return null;
  const perLayerPerToken = (a.headCountKv * a.keyLength + a.headCountKv * a.valueLength) * bpe;
  return fullAttentionLayerCount(a) * perLayerPerToken;
}

/**
 * Measured KV cache size in GiB at `contextSize`. Null when the cache type is
 * not recognised — never a guess, because a wrong number here is what makes a
 * runnable configuration look impossible (or the reverse, which is worse).
 */
export function measuredKvCacheGb(
  a: GgufArchitecture,
  contextSize: number,
  cacheType: string,
): number | null {
  const perToken = kvBytesPerToken(a, cacheType);
  if (perToken === null) return null;
  const ctx = Math.max(512, Math.floor(contextSize));
  return (perToken * ctx) / 1024 ** 3;
}

/**
 * The context floor for this model: never below LLAMA_CONTEXT_FLOOR, but never
 * above what the model itself declares. A model that states no maximum keeps
 * the floor.
 */
export function contextFloorFor(a: GgufArchitecture | null): number {
  if (!a || !a.contextLength) return LLAMA_CONTEXT_FLOOR;
  return Math.min(LLAMA_CONTEXT_FLOOR, Math.floor(a.contextLength));
}

/** True when the model's own maximum can hold the standard floor. */
export function supportsStandardContext(a: GgufArchitecture | null): boolean {
  return !!a && a.contextLength >= LLAMA_CONTEXT_FLOOR;
}

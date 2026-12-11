// Minimal, defensive ZIP reader — enough for EPUB (and any deflate/stored zip)
// without adding a dependency to a shipped Electron app.
//
// Only what a reader needs: end-of-central-directory, the central directory, and
// per-entry local headers. Entries are read into memory, never written to disk,
// and every declared size is checked against a cap before inflating, so a
// malicious or truncated container fails loudly instead of exhausting memory.

import * as zlib from "zlib";

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  /** Offset of the local file header. */
  headerOffset: number;
  /**
   * Declared size is above the caller's per-entry cap. The entry is listed so the
   * caller can report it, but reading it fails. Measured on a real course archive:
   * one 1.3 MB 3D model among 42 entries made the whole zip unreadable when this
   * threw, which is a cap deciding archive readability instead of entry readability.
   */
  tooLarge?: boolean;
}

export interface ZipReadOptions {
  /** Refuse archives declaring more than this many uncompressed bytes. */
  maxTotalBytes?: number;
  /** Refuse a single entry above this size. */
  maxEntryBytes?: number;
  maxEntries?: number;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const DEFAULT_MAX_TOTAL = 512 * 1024 * 1024;
const DEFAULT_MAX_ENTRY = 64 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 20_000;

function findEndOfCentralDirectory(buf: Buffer): number {
  // The comment field is at most 65535 bytes, so EOCD starts within that window.
  const start = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= start; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIGNATURE) return i;
  }
  throw new Error("not a zip container: end-of-central-directory record not found");
}

/** Central-directory entries in archive order — callers decide what to read. */
export function listZipEntries(buf: Buffer, options?: ZipReadOptions): ZipEntry[] {
  const maxTotal = options?.maxTotalBytes ?? DEFAULT_MAX_TOTAL;
  const maxEntry = options?.maxEntryBytes ?? DEFAULT_MAX_ENTRY;
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const eocd = findEndOfCentralDirectory(buf);
  const count = buf.readUInt16LE(eocd + 10);
  const directorySize = buf.readUInt32LE(eocd + 12);
  const directoryOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    throw new Error("zip64 containers are not supported");
  }
  if (directoryOffset + directorySize > buf.length) {
    throw new Error("zip central directory points outside the file (truncated container)");
  }
  const entries: ZipEntry[] = [];
  let declaredTotal = 0;
  let at = directoryOffset;
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== CENTRAL_SIGNATURE) {
      throw new Error(`zip central directory entry ${index + 1} of ${count} is corrupt`);
    }
    const method = buf.readUInt16LE(at + 10);
    const compressedSize = buf.readUInt32LE(at + 20);
    const uncompressedSize = buf.readUInt32LE(at + 24);
    const nameLength = buf.readUInt16LE(at + 28);
    const extraLength = buf.readUInt16LE(at + 30);
    const commentLength = buf.readUInt16LE(at + 32);
    const headerOffset = buf.readUInt32LE(at + 42);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || headerOffset === 0xffffffff) {
      throw new Error("zip64 entries are not supported");
    }
    const name = buf.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    declaredTotal += uncompressedSize;
    if (declaredTotal > maxTotal) {
      throw new Error(`zip container declares more than the ${maxTotal}-byte cap`);
    }
    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      headerOffset,
      ...(uncompressedSize > maxEntry ? { tooLarge: true as const } : {}),
    });
    if (entries.length > maxEntries) {
      throw new Error(`zip container has more than ${maxEntries} entries`);
    }
  }
  return entries;
}

/** Inflate (or copy) one entry's bytes. */
export function readZipEntry(buf: Buffer, entry: ZipEntry): Buffer {
  if (entry.tooLarge) {
    throw new Error(
      `zip entry ${entry.name} declares ${entry.uncompressedSize} bytes, above this reader's per-entry cap; ` +
        `extract it separately if it is needed`,
    );
  }
  const at = entry.headerOffset;
  if (at + 30 > buf.length || buf.readUInt32LE(at) !== LOCAL_SIGNATURE) {
    throw new Error(`zip entry ${entry.name} has no local header`);
  }
  const nameLength = buf.readUInt16LE(at + 26);
  const extraLength = buf.readUInt16LE(at + 28);
  const start = at + 30 + nameLength + extraLength;
  const end = start + entry.compressedSize;
  if (end > buf.length) throw new Error(`zip entry ${entry.name} is truncated`);
  const raw = buf.subarray(start, end);
  if (entry.method === 0) return Buffer.from(raw);
  if (entry.method !== 8) {
    throw new Error(`zip entry ${entry.name} uses unsupported compression method ${entry.method}`);
  }
  let out: Buffer;
  try {
    out = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(entry.uncompressedSize, 1024) * 2 });
  } catch (error) {
    throw new Error(`zip entry ${entry.name} failed to inflate: ${error instanceof Error ? error.message : String(error)}`);
  }
  return out;
}

/** Case-insensitive lookup by exact entry name. */
export function findZipEntry(entries: ZipEntry[], name: string): ZipEntry | undefined {
  const wanted = name.toLowerCase();
  return entries.find((entry) => entry.name.toLowerCase() === wanted);
}

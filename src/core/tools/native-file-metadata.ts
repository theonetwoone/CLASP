// Static readback of a saved file, after the same visibility and path checks as read_file.
// No project execution, decompression, embedded expressions or external references.
import { createHash } from "crypto";
import { promises as fs } from "fs";
import { extname } from "path";
import { TextDecoder } from "util";
import type { ToolResult } from "./registry";

const HASH_LIMIT = 8 * 1024 * 1024;
const JSON_LIMIT = 2 * 1024 * 1024;
type Read = (offset: number, length: number) => Promise<Buffer>;
type Fields = Record<string, string | number | boolean>;

function check(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Error(why);
}

async function photoshop(read: Read, size: number, extension: string): Promise<Fields> {
  const h = await read(0, 26);
  const large = extension === ".psb";
  check(h.toString("latin1", 0, 4) === "8BPS" && h.readUInt16BE(4) === (large ? 2 : 1) &&
    h.subarray(6, 12).every(n => n === 0), "Photoshop signature/version mismatch");
  const width = h.readUInt32BE(18), height = h.readUInt32BE(14), channels = h.readUInt16BE(12);
  const bitsPerChannel = h.readUInt16BE(22), colorMode = h.readUInt16BE(24);
  check(width > 0 && height > 0 && Math.max(width, height) <= (large ? 300000 : 30000) &&
    channels > 0 && channels <= 56 && [1, 8, 16, 32].includes(bitsPerChannel), "Invalid Photoshop canvas fields");
  // Skip color data and image resources. Lengths are positions, never allocation sizes.
  let p = 26;
  for (let i = 0; i < 2; i++) p += 4 + (await read(p, 4)).readUInt32BE();
  const word = large ? 8 : 4;
  const length = async (at: number) => large ? Number((await read(at, 8)).readBigUInt64BE()) : (await read(at, 4)).readUInt32BE();
  const maskLength = await length(p);
  p += word;
  check(Number.isSafeInteger(maskLength) && p + maskLength + 2 < size, "Truncated layer or image section");
  let layerRecords: number | undefined;
  if (maskLength) {
    check(maskLength >= word, "Truncated layer mask length");
    const layerLength = await length(p);
    check(layerLength <= maskLength - word && layerLength !== 1, "Invalid layer data length");
    if (layerLength >= 2) {
      layerRecords = Math.abs((await read(p + word, 2)).readInt16BE());
      check(layerRecords * 18 <= layerLength - 2, "Layer count exceeds declared data");
    }
  }
  const pixels = p + maskLength, compression = (await read(pixels, 2)).readUInt16BE();
  check(compression <= 3, "Unknown Photoshop image compression");
  if (compression === 0) check(size - pixels - 2 >= Math.ceil(width * bitsPerChannel / 8) * height * channels,
    "Truncated uncompressed image data");
  const modes: Record<number, string> = { 0: "bitmap", 1: "gray", 2: "indexed", 3: "RGB", 4: "CMYK", 7: "multichannel", 8: "duotone", 9: "Lab" };
  return { format: large ? "PSB" : "PSD", width, height, channels, bitsPerChannel, colorMode: modes[colorMode] ?? colorMode,
    ...(layerRecords !== undefined ? { declaredLayerRecords: layerRecords } : {}) };
}

async function glb(read: Read, size: number): Promise<Fields> {
  const h = await read(0, 20);
  check(h.toString("latin1", 0, 4) === "glTF" && h.readUInt32LE(4) === 2, "Expected GLB 2.0");
  check(h.readUInt32LE(8) === size, "GLB declared length differs from saved length");
  const jsonBytes = h.readUInt32LE(12);
  check(jsonBytes > 0 && !(jsonBytes % 4) && jsonBytes <= size - 20 && h.toString("latin1", 16, 20) === "JSON",
    "Invalid GLB JSON chunk");
  let at = 20 + jsonBytes;
  for (let chunks = 0; at < size; chunks++) {
    check(chunks < 64, "GLB chunk scan limit exceeded");
    const chunk = await read(at, 8), bytes = chunk.readUInt32LE();
    check(!(bytes % 4) && at + 8 + bytes <= size, "Invalid GLB chunk length");
    at += 8 + bytes;
  }
  const fields: Fields = { format: "GLB 2.0", jsonBytes };
  if (jsonBytes > JSON_LIMIT) return { ...fields, scope: "container only; JSON exceeds 2 MiB scan limit" };
  const raw = await read(20, jsonBytes);
  let doc;
  try { doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); }
  catch { throw new Error("Malformed GLB JSON"); }
  check(doc?.asset?.version === "2.0", "Expected glTF asset version 2.0");
  for (const key of ["scenes", "nodes", "meshes", "materials", "animations", "skins", "cameras", "images"]) {
    check(doc[key] === undefined || Array.isArray(doc[key]), `Invalid GLB ${key} collection`);
    fields[key] = doc[key]?.length ?? 0;
  }
  return fields;
}

async function wav(read: Read, size: number): Promise<Fields> {
  const h = await read(0, 12);
  check(h.toString("latin1", 0, 4) === "RIFF" && h.toString("latin1", 8, 12) === "WAVE", "Expected RIFF/WAVE");
  check(h.readUInt32LE(4) + 8 === size, "RIFF declared length differs from saved length");
  let at = 12, fmt: Buffer | undefined, audioBytes: number | undefined;
  for (let chunks = 0; at < size; chunks++) {
    check(chunks < 128, "WAVE chunk scan limit exceeded");
    const chunk = await read(at, 8), n = chunk.readUInt32LE(4), kind = chunk.toString("latin1", 0, 4);
    at += 8;
    check(at + n <= size, "Truncated WAVE chunk");
    if (kind === "fmt ") {
      check(!fmt && n >= 16, "Invalid WAVE format chunk");
      fmt = await read(at, 16);
    } else if (kind === "data") {
      check(audioBytes === undefined, "Multiple WAVE data chunks unsupported");
      audioBytes = n;
    }
    at += n + (n & 1);
  }
  check(fmt && audioBytes !== undefined && at === size, "Missing WAVE format, data or padding");
  const codec = fmt.readUInt16LE(), channels = fmt.readUInt16LE(2), sampleRateHz = fmt.readUInt32LE(4);
  const align = fmt.readUInt16LE(12), bitsPerSample = fmt.readUInt16LE(14);
  check(channels && sampleRateHz && align, "Invalid WAVE sample fields");
  const fields: Fields = { format: "WAVE", codec, channels, sampleRateHz, bitsPerSample, audioBytes };
  if (codec === 1 || codec === 3) {
    check(channels * Math.ceil(bitsPerSample / 8) === align && fmt.readUInt32LE(8) === align * sampleRateHz &&
      audioBytes % align === 0, "Inconsistent PCM/float frame size or byte rate");
    fields.frames = audioBytes / align;
    fields.durationSeconds = fields.frames / sampleRateHz;
  }
  return fields;
}

async function blender(read: Read, size: number): Promise<Fields> {
  const h = await read(0, Math.min(20, size));
  const compression = h.subarray(0, 4).toString("hex");
  if (compression === "28b52ffd" || compression.startsWith("1f8b08")) {
    return { format: compression === "28b52ffd" ? "Zstandard" : "gzip",
      scope: "compression signature only; Blender identity and version unverified" };
  }
  const header = h.toString("latin1");
  check(header.startsWith("BLENDER") && size > 12, "Unrecognized or truncated Blender header");
  const legacy = /^BLENDER([_-])([vV])(\d{3})/.exec(header);
  if (!legacy) return { format: "BLENDER signature", scope: "unrecognized header layout; version unknown" };
  const pointerBytes = legacy[1] === "-" ? 8 : 4;
  check(size >= 12 + 16 + pointerBytes, "Truncated Blender block header");
  return { format: "BLENDER", fileVersionCode: legacy[3], pointerBytes, endian: legacy[2] === "v" ? "little" : "big" };
}

/** The caller owns path authority. Only known binary formats enter this branch. */
export async function nativeFileMetadata(abs: string, rel: string): Promise<ToolResult | undefined> {
  const extension = extname(abs).toLowerCase();
  if (![".glb", ".psd", ".psb", ".wav", ".blend"].includes(extension)) return;
  const handle = await fs.open(abs, "r");
  try {
    const stat = await handle.stat();
    check(stat.isFile() && Number.isSafeInteger(stat.size), "Expected a regular saved file");
    const read: Read = async (offset, length) => {
      check(offset >= 0 && offset + length <= stat.size, "Truncated file or invalid section length");
      const bytes = Buffer.alloc(length);
      check((await handle.read(bytes, 0, length, offset)).bytesRead === length, "Short read; retry after save");
      return bytes;
    };
    const metadata = extension === ".glb" ? await glb(read, stat.size)
      : extension === ".wav" ? await wav(read, stat.size)
      : extension === ".blend" ? await blender(read, stat.size) : await photoshop(read, stat.size, extension);
    const sha256 = stat.size <= HASH_LIMIT ? createHash("sha256").update(await read(0, stat.size)).digest("hex") : undefined;
    const after = await fs.stat(abs);
    check(stat.ino === after.ino && stat.dev === after.dev && stat.size === after.size &&
      stat.mtimeMs === after.mtimeMs && stat.ctimeMs === after.ctimeMs, "File changed during inspection; retry after save");
    return { ok: true,
      output: `${rel} (${stat.size} bytes, ${sha256 ? "sha256 " + sha256 : "hash omitted above 8 MiB"})\n` +
        `Saved-file metadata: ${JSON.stringify(metadata)}\nStructural read only. Rendering, playback and application behavior remain unverified.`,
      data: { path: rel, mode: "native-metadata", totalBytes: stat.size, modifiedMs: stat.mtimeMs,
        ...(sha256 ? { sha256 } : {}), metadata },
    };
  } catch (error) {
    return { ok: false, output: "", error: `${rel}: ${error instanceof Error ? error.message : "metadata read failed"}` };
  } finally { await handle.close(); }
}

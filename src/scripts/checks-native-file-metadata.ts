import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createHash } from "node:crypto";
import { registerFsTools } from "../core/tools/fs";
import { Registry } from "../core/tools/registry";
import { CheckpointStore } from "../core/tools/checkpoints";

// Synthetic files exercised through the real registry. No external files or application launches.
export async function runNativeFileMetadataCheck(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-native-fixture-"));
  try {
    const registry = new Registry();
    registerFsTools(registry);
    const ctx = { root, runId: "native-file", hiddenPaths: ["hidden.psd"], checkpoints: new CheckpointStore(root),
      approval: async () => { throw new Error("unexpected approval request"); } };
    const write = (name: string, value: Buffer) => fs.writeFileSync(path.join(root, name), value);
    const read = (file: string, extra = {}) => registry.dispatch("read_file", { path: file, ...extra }, ctx);
    const metadata = async (name: string, value: Buffer) => {
      write(name, value);
      const result = await read(name);
      assert.ok(result.ok, result.error);
      assert.equal(result.data?.mode, "native-metadata");
      assert.equal(result.data?.sha256, createHash("sha256").update(value).digest("hex"));
      assert.match(result.output, /remain unverified/);
      assert.equal(result.data?.shots, undefined);
      return result.data!.metadata as Record<string, unknown>;
    };
    for (const large of [false, true]) {
      const psd = Buffer.alloc((large ? 44 : 40) + 18);
      psd.write("8BPS"); psd.writeUInt16BE(large ? 2 : 1, 4); psd.writeUInt16BE(3, 12);
      psd.writeUInt32BE(3, 14); psd.writeUInt32BE(2, 18); psd.writeUInt16BE(8, 22); psd.writeUInt16BE(3, 24);
      const meta = await metadata(large ? "art.psb" : "art.psd", psd);
      assert.equal(meta.width, 2); assert.equal(meta.height, 3); assert.equal(meta.colorMode, "RGB");
      write("truncated.psd", psd.subarray(0, 27));
      assert.equal((await read("truncated.psd")).ok, false);
      write("hidden.psd", psd);
      assert.equal((await read("hidden.psd")).ok, false);
    }
    const json = Buffer.from(JSON.stringify({ asset: { version: "2.0" }, scenes: [{}], nodes: [{}, {}],
      meshes: [{}], materials: [{}], animations: [{}, {}], images: [{ uri: "NEVER_LOAD_EXTERNAL" }] }));
    const glb = Buffer.alloc(20 + Math.ceil(json.length / 4) * 4, 32);
    glb.write("glTF"); glb.writeUInt32LE(2, 4); glb.writeUInt32LE(glb.length, 8);
    glb.writeUInt32LE(glb.length - 20, 12); glb.write("JSON", 16); json.copy(glb, 20);
    const scene = await metadata("model.GLB", glb);
    assert.equal(scene.animations, 2); assert.equal(scene.meshes, 1);
    assert.ok(!JSON.stringify(scene).includes("NEVER_LOAD_EXTERNAL"));
    write("truncated.glb", glb.subarray(0, 22));
    assert.equal((await read("truncated.glb")).ok, false);
    const wav = Buffer.alloc(44 + 16000);
    wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(16000, 40);
    assert.equal((await metadata("audio.wav", wav)).durationSeconds, 1);
    wav.writeUInt32LE(9999999, 40); write("bad.wav", wav); assert.equal((await read("bad.wav")).ok, false);
    const blend = Buffer.alloc(36); blend.write("BLENDER-v403ENDB");
    assert.equal((await metadata("scene.blend", blend)).fileVersionCode, "403");
    assert.match(String((await metadata("compressed.blend", Buffer.from("28b52ffd", "hex"))).scope), /unverified/);
    assert.match(String((await metadata("future.blend", Buffer.from("BLENDER??future-header"))).scope), /unknown/);
    const batch = await registry.dispatch("read_files", { files: [{ path: "audio.wav" }, { path: "art.psd" }] }, ctx);
    assert.ok(batch.ok, batch.error); assert.match(batch.output, /sampleRateHz/); assert.match(batch.output, /colorMode/);
    assert.equal((await read("model.GLB", { startByte: 0, endByte: 4 })).data?.mode, "bytes");
    assert.equal((await read("../blocked.wav")).ok, false);
    const big = path.join(root, "large.blend");
    write("large.blend", blend);
    fs.truncateSync(big, 9 * 1024 * 1024);
    const bounded = await read("large.blend");
    assert.ok(bounded.ok); assert.equal(bounded.data?.sha256, undefined);
    assert.match(bounded.output, /hash omitted/);
    console.log("PASS native metadata through read_file and read_files, five formats, bounds, corrupt files and visibility");
  } finally {
    if (path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith("clasp-native-fixture-")) {
      fs.rmSync(root, { force: true, recursive: true });
    }
  }
}

if (require.main === module) runNativeFileMetadataCheck().catch(error => { console.error(error); process.exitCode = 1; });

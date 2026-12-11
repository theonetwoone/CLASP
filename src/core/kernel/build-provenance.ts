import * as fs from "fs";
import * as path from "path";
import { createHash } from "crypto";
import { z } from "zod";
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const fact = z.object({ module: z.string(), line: z.number().int().positive(), sha256: digest }).strict();
export const BuildProvenanceSchema = z.object({
  schemaVersion: z.literal(1), generatedAt: z.string(), version: z.string(), revision: z.string(), sourceHash: digest,
  providerSourceHash: digest.optional(),
  modules: z.array(z.object({ path: z.string(), owner: z.string(), sha256: digest, bytes: z.number().nonnegative(), compiledPath: z.string(), compiledSha256: digest.nullable() }).strict()),
  tools: z.record(z.string(), z.array(fact)), schemas: z.record(z.string(), fact), rpc: z.record(z.string(), fact),
}).strict();
export type BuildProvenance = z.infer<typeof BuildProvenanceSchema>;
const appRoot = path.resolve(__dirname, "../../..");
/** Running CLASP checkout (install), not the current workdir. */
export function claspInstallRoot(): string {
  return appRoot;
}
export function readBuildProvenance(): BuildProvenance | undefined {
  const file = path.join(appRoot, "dist", "build-provenance.json");
  if (!fs.existsSync(file)) return undefined;
  const value = BuildProvenanceSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
  if (sha(JSON.stringify(value.modules.map(item => [item.path, item.sha256]))) !== value.sourceHash) throw new Error("build provenance aggregate hash mismatch; compile again");
  return value;
}
export function inspectImplementation(moduleId: string, line = 1, count = 100) {
  const manifest = readBuildProvenance(), module = manifest?.modules.find(item => item.path === moduleId);
  if (!module) throw new Error("Unknown implementation module; select an exact manifest module path.");
  const sourceFile = path.resolve(appRoot, module.path), compiledFile = path.resolve(appRoot, module.compiledPath);
  if (![sourceFile, compiledFile].every(file => file.startsWith(appRoot + path.sep))) throw new Error("invalid provenance module path");
  const sourceAvailable = fs.existsSync(sourceFile), file = sourceAvailable ? sourceFile : compiledFile;
  if (!fs.existsSync(file)) return { module, status: "unavailable", limitation: "Packaged build contains neither this source nor a readable compiled owner." };
  const bytes = fs.readFileSync(file), expected = sourceAvailable ? module.sha256 : module.compiledSha256;
  const matchesBuild = sha(bytes) === expected;
  const lines = bytes.toString("utf8").split(/\r?\n/), from = Math.max(1, Math.floor(line)), end = Math.min(lines.length, from + Math.min(200, Math.max(1, count)) - 1);
  return { module, status: matchesBuild ? "build-matched" : "changed-since-build", form: sourceAvailable ? "source" : "compiled",
    from, end, totalLines: lines.length, nextLine: end < lines.length ? end + 1 : undefined, text: lines.slice(from - 1, end).join("\n") };
}
export function validateBuildFiles() {
  const manifest = readBuildProvenance();
  if (!manifest) return { ok: false, checks: ["manifest unavailable"], limitations: ["No source integrity claim can be made until compilation generates provenance."] };
  const mismatches: string[] = [], absent: string[] = [];
  for (const item of manifest.modules) {
    const file = path.resolve(appRoot, item.compiledPath);
    if (!file.startsWith(appRoot + path.sep)) throw new Error("invalid build module path");
    if (!fs.existsSync(file)) { absent.push(item.compiledPath); continue; }
    if (sha(fs.readFileSync(file)) !== item.compiledSha256) mismatches.push(item.compiledPath);
  }
  const missingRuntime = absent.filter(file => file.startsWith("dist/") || file.startsWith("src/renderer/"));
  return { ok: !mismatches.length && !missingRuntime.length, checks: ["manifest schema", "aggregate source hash", "available compiled/runtime file hashes"], mismatches, absent, missingRuntime,
    limitations: ["Read-only integrity check; does not compile, run tests, prove semantic quality or verify absent source files."] };
}

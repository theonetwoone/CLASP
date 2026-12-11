// Mechanics for managed MCP installs. No package code runs during proposal resolution.
import * as fs from "fs";
import * as path from "path";
import { createHash } from "crypto";
import { execFile } from "child_process";
import { promisify } from "util";
import { z } from "zod";
const exec = promisify(execFile);
const operations = new Map<AbortController, string>();
export function mcpOperation(root: string, parent?: AbortSignal): { signal: AbortSignal; release(): void } {
  const controller = new AbortController(), abort = () => controller.abort(parent?.reason);
  parent?.addEventListener("abort", abort, { once: true }); if (parent?.aborted) abort();
  operations.set(controller, root);
  return { signal: controller.signal, release: () => { parent?.removeEventListener("abort", abort); operations.delete(controller); } };
}
export function stopMcpOperations(root?: string): void { for (const [controller, owner] of operations) if (!root || root === owner) controller.abort(new Error("Managed MCP operation stopped by CLASP")); }
export const RuntimeFileSchema = z.object({ relative: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export const RuntimeSourceSchema = z.object({ kind: z.enum(["npm", "python"]), root: z.string(), executable: z.string(),
  version: z.string(), packageManager: z.string(), files: z.array(RuntimeFileSchema).min(1) }).strict();
export type RuntimeSource = z.infer<typeof RuntimeSourceSchema>;
export function confined(root: string, relative: string): string {
  if (fs.existsSync(root) && fs.lstatSync(root).isSymbolicLink()) throw new Error("managed root is a link; select an owned physical install location");
  if (!relative || path.isAbsolute(relative)) throw new Error("managed artifact requires a relative path");
  const target = path.resolve(root, relative), rel = path.relative(path.resolve(root), target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(":")) throw new Error("managed artifact escaped its install directory");
  let cursor = path.resolve(root);
  for (const segment of rel.split(path.sep)) {
    cursor = path.join(cursor, segment);
    if (fs.existsSync(cursor) && fs.lstatSync(cursor).isSymbolicLink()) throw new Error("managed artifact traverses a link");
  }
  return target;
}
export function hashFile(file: string): string { return createHash("sha256").update(fs.readFileSync(file)).digest("hex"); }
export function hashJson(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
export function inventory(root: string, starts: string[], skip?: (relative: string) => boolean): Array<z.infer<typeof RuntimeFileSchema>> {
  const files: Array<z.infer<typeof RuntimeFileSchema>> = [], queue = [...starts];
  while (queue.length) {
    const relative = queue.pop()!; if (skip?.(relative)) continue;
    const file = confined(root, relative), stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) throw new Error(`Runtime source contains a link: ${relative}`);
    if (stat.isDirectory()) queue.push(...fs.readdirSync(file).map(name => path.join(relative, name)));
    else if (stat.isFile()) files.push({ relative, sha256: hashFile(file) });
  }
  return files.sort((a, b) => a.relative.localeCompare(b.relative));
}
export function copyRuntime(source: RuntimeSource, target: string): void {
  for (const file of source.files) {
    const original = confined(source.root, file.relative), destination = confined(target, file.relative);
    if (hashFile(original) !== file.sha256) throw new Error("Runtime changed since approval; prepare a new installation proposal");
    fs.mkdirSync(path.dirname(destination), { recursive: true }); fs.copyFileSync(original, destination);
    if (hashFile(destination) !== file.sha256) throw new Error("Runtime copy failed integrity validation");
  }
}
export async function command(executable: string, args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  const { stdout } = await exec(executable, args, { cwd, signal, windowsHide: true, timeout: 300_000, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, PIP_CONFIG_FILE: process.platform === "win32" ? "NUL" : "/dev/null", PIP_DISABLE_PIP_VERSION_CHECK: "1",
      NPM_CONFIG_USERCONFIG: path.join(cwd, ".clasp-empty-npmrc"), NPM_CONFIG_CACHE: path.join(cwd, ".package-cache"),
      PYTHONNOUSERSITE: "1", PYTHONPATH: "", npm_config_prefix: cwd } });
  return stdout.trim();
}
export async function discoverRuntime(kind: "npm" | "python", cwd: string, selected?: string, signal?: AbortSignal): Promise<RuntimeSource> {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Managed MCP package installation currently requires Windows x64. HTTP and reviewed manual connections remain available.");
  const candidates = selected ? [path.resolve(selected)] : (await command("where.exe", [kind === "npm" ? "node.exe" : "python.exe"], cwd, signal).catch(() => "")).split(/\r?\n/).filter(Boolean);
  for (const executable of candidates) {
    try {
      if (!path.isAbsolute(executable) || /[\\/]WindowsApps[\\/]/i.test(executable) || path.basename(executable).toLowerCase() !== (kind === "npm" ? "node.exe" : "python.exe")) continue;
      if (kind === "npm") {
        const root = path.dirname(executable), manager = "node_modules/npm/bin/npm-cli.js";
        if (!fs.existsSync(confined(root, manager))) continue;
        const version = await command(executable, ["--version"], cwd, signal);
        if (!/^v\d+\.\d+\.\d+$/.test(version)) continue;
        return { kind, root, executable: path.basename(executable), version, packageManager: manager,
          files: inventory(root, [path.basename(executable), "node_modules/npm"]) };
      }
      const detail = JSON.parse(await command(executable, ["-I", "-c", "import sys,json; print(json.dumps({'root':sys.base_prefix,'version':sys.version.split()[0]}))"], cwd, signal));
      const root = path.resolve(detail.root), manager = fs.readdirSync(confined(root, "Lib/ensurepip/_bundled")).find(name => /^pip-.*\.whl$/.test(name));
      if (!manager) continue;
      const starts = fs.readdirSync(root).filter(name => /^(?:python(?:3|\d{2,3})?\.dll|python\.exe|vcruntime.*\.dll|Lib|DLLs|LICENSE\.txt)$/i.test(name));
      return { kind, root, executable: "python.exe", version: String(detail.version), packageManager: `Lib/ensurepip/_bundled/${manager}`,
        files: inventory(root, starts, relative => /(?:^|[\\/])(?:site-packages|__pycache__)(?:[\\/]|$)/i.test(relative)) };
    } catch (error) { if (signal?.aborted) throw error; }
  }
  throw new Error(`No copyable ${kind === "npm" ? "Node.js + npm" : "Python + ensurepip"} runtime found. Select an installed executable in the managed install form. CLASP copies it into its own immutable store; the original is not changed.`);
}
export function managerCommand(runtime: RuntimeSource, runtimeRoot: string, args: string[]): { executable: string; args: string[] } {
  const executable = confined(runtimeRoot, runtime.executable), manager = confined(runtimeRoot, runtime.packageManager);
  return runtime.kind === "npm" ? { executable, args: [manager, ...args] }
    : { executable, args: ["-I", "-c", "import sys,runpy; sys.path.insert(0,sys.argv.pop(1)); sys.argv[0]='pip'; runpy.run_module('pip',run_name='__main__')", manager, ...args] };
}
export async function checkedJson(url: string, signal?: AbortSignal): Promise<Record<string, any>> {
  const parsed = new URL(url); if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new Error("Package metadata must use HTTPS without URL credentials");
  const response = await fetch(url, { signal: signal || AbortSignal.timeout(30_000), redirect: "error" });
  if (!response.ok) throw new Error(`Package metadata HTTP ${response.status}`);
  return z.record(z.string(), z.any()).parse(await response.json());
}

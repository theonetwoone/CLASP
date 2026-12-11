import * as fs from "fs";
import * as path from "path";
import { createHash } from "crypto";
import { z } from "zod";
import { defaultWorkspacePathPolicy } from "../workspace/path-policy";

export const InventoryEntrySchema = z.object({
  path: z.string(), kind: z.enum(["directory", "text", "pdf", "image", "video", "audio", "binary"]),
  state: z.enum(["queued", "excluded", "inaccessible", "deferred"]), reason: z.string().optional(),
  bytes: z.number().nonnegative().optional(), modifiedAt: z.number().optional(),
});
export type InventoryEntry = z.infer<typeof InventoryEntrySchema>;
const StateSchema = z.object({ schemaVersion: z.literal(1), root: z.string(), pending: z.array(z.string()),
  seen: z.array(z.string()), pages: z.number().int().nonnegative(), complete: z.boolean() });
type InventoryState = z.infer<typeof StateSchema>;
export const inventoryHash = (value: string): string => createHash("sha256").update(value).digest("hex");
export function atomicIngestJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value), "utf8");
  fs.renameSync(temporary, file);
}

export function sourceModality(file: string): InventoryEntry["kind"] {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".pdf") return "pdf";
  if (/^\.(png|jpe?g|gif|webp|bmp|tiff?|avif|heic)$/.test(ext)) return "image";
  if (/^\.(mp4|webm|mov|mkv|avi|m4v)$/.test(ext)) return "video";
  if (/^\.(mp3|wav|flac|ogg|m4a|aac|opus)$/.test(ext)) return "audio";
  if (/^\.(zip|rar|7z|gz|tgz|tar|exe|dll|gguf|bin|woff2?|ttf|otf|docx?|pptx?|xlsx?|epub)$/.test(ext)) return "binary";
  const descriptor = fs.openSync(file, "r");
  try {
    const prefix = Buffer.alloc(8192);
    const size = fs.readSync(descriptor, prefix, 0, prefix.length, 0);
    return prefix.subarray(0, size).includes(0) ? "binary" : "text";
  } finally { fs.closeSync(descriptor); }
}

/** Immutable inventory pages plus a durable frontier. Page size is a transport
 * bound, never a source count/depth limit. Links/junctions are recorded, not followed. */
export async function inventoryFolder(root: string, directory: string,
  onPage: (entries: InventoryEntry[], page: number) => Promise<void>, signal?: AbortSignal): Promise<void> {
  const stateFile = path.join(directory, "inventory.json");
  let state: InventoryState = fs.existsSync(stateFile)
    ? StateSchema.parse(JSON.parse(fs.readFileSync(stateFile, "utf8")))
    : { schemaVersion: 1, root: path.resolve(root), pending: [path.resolve(root)], seen: [], pages: 0, complete: false };
  if (state.root !== path.resolve(root)) throw new Error("inventory root changed; retained inventory requires repair");
  // Replay committed pages into idempotent source IDs before advancing. A crash
  // between page commit and job save can never lose the page's work items.
  for (let page = 0; page < state.pages; page++) {
    signal?.throwIfAborted();
    const entries = z.array(InventoryEntrySchema).parse(JSON.parse(fs.readFileSync(path.join(directory, `page-${page}.json`), "utf8")));
    await onPage(entries, page);
  }
  const seen = new Set(state.seen);
  let commitFailed = false;
  const commit = async (entries: InventoryEntry[]): Promise<void> => {
    try {
    const page = state.pages++;
    atomicIngestJson(path.join(directory, `page-${page}.json`), entries);
    state.seen = [...seen];
    atomicIngestJson(stateFile, state);
    await onPage(entries, page);
    } catch (error) { commitFailed = true; throw error; }
  };
  while (state.pending.length) {
    signal?.throwIfAborted();
    const next = state.pending[0];
    let entries: InventoryEntry[] = [];
    try {
      if (fs.lstatSync(next).isSymbolicLink()) {
        state.pending.shift();
        await commit([{ path: next, kind: "directory", state: "excluded", reason: "symbolic link/junction is not followed automatically" }]);
        continue;
      }
      const real = fs.realpathSync(next);
      if (seen.has(real)) { state.pending.shift(); atomicIngestJson(stateFile, state); continue; }
      const handle = await fs.promises.opendir(next);
      // Keep this directory on the frontier until EOF. Resume may enumerate it
      // again, but pages/source identities are deduplicated without reacquisition.
      for await (const entry of handle) {
        signal?.throwIfAborted();
        const full = path.join(next, entry.name);
        const excluded = defaultWorkspacePathPolicy.exclusion(root, full);
        if (excluded || entry.isSymbolicLink()) {
          entries.push({ path: full, kind: entry.isDirectory() || entry.isSymbolicLink() ? "directory" : "binary", state: "excluded", reason: excluded || "symbolic link/junction; not followed automatically" });
        } else if (entry.isDirectory()) {
          if (!state.pending.includes(full)) state.pending.push(full);
        } else {
          try {
            const stat = fs.lstatSync(full);
            if (!stat.isFile()) entries.push({ path: full, kind: "binary", state: "excluded", reason: "not a regular file" });
            else entries.push({ path: full, kind: sourceModality(full), state: "queued", bytes: stat.size, modifiedAt: stat.mtimeMs });
          } catch (error) { entries.push({ path: full, kind: "binary", state: "inaccessible", reason: String(error) }); }
        }
        if (entries.length >= 128) { await commit(entries); entries = []; }
      }
      seen.add(real);
      state.pending.shift();
      await commit(entries);
    } catch (error) {
      if (signal?.aborted || commitFailed) throw error;
      state.pending.shift();
      await commit([...entries, { path: next, kind: "directory", state: "inaccessible", reason: String(error) }]);
    }
  }
  state.complete = true;
  atomicIngestJson(stateFile, state);
}

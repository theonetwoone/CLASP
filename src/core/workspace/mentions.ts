import * as fs from "fs";
import * as path from "path";
import { z } from "zod";
import { defaultWorkspacePathPolicy } from "./path-policy";

export const WorkspaceMentionKindSchema = z.enum(["file", "folder"]);

export const WorkspaceMentionItemSchema = z.object({
  path: z.string().min(1).max(2_000),
  name: z.string().min(1).max(500),
  kind: WorkspaceMentionKindSchema,
}).strict();

export type WorkspaceMentionItem = z.infer<typeof WorkspaceMentionItemSchema>;

export const WorkspaceMentionQuerySchema = z.object({
  query: z.string().max(240).default(""),
  limit: z.coerce.number().int().min(1).max(50).default(24),
}).strict();

interface CachedWorkspaceIndex {
  createdAt: number;
  items: WorkspaceMentionItem[];
  truncated: boolean;
}

const INDEX_TTL_MS = 15_000;
const MAX_SCANNED_ENTRIES = 25_000;
const MAX_DEPTH = 16;
const indexCache = new Map<string, CachedWorkspaceIndex>();

function normalizedRelative(root: string, candidate: string): string | null {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return (relative || ".").replace(/\\/g, "/");
}

function buildWorkspaceIndex(root: string): CachedWorkspaceIndex {
  const resolvedRoot = path.resolve(root);
  const items: WorkspaceMentionItem[] = [{
    path: ".",
    name: path.basename(resolvedRoot) || resolvedRoot,
    kind: "folder",
  }];
  const queue: Array<{ absolute: string; depth: number }> = [{ absolute: resolvedRoot, depth: 0 }];
  let scanned = 0;

  while (queue.length && scanned < MAX_SCANNED_ENTRIES) {
    const current = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.absolute, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });
    for (const entry of entries) {
      if (scanned >= MAX_SCANNED_ENTRIES) break;
      scanned += 1;
      const absolute = path.join(current.absolute, entry.name);
      if (defaultWorkspacePathPolicy.isExcluded(resolvedRoot, absolute)) continue;
      const relative = normalizedRelative(resolvedRoot, absolute);
      if (!relative) continue;
      if (entry.isDirectory()) {
        items.push({ path: relative, name: entry.name, kind: "folder" });
        if (current.depth < MAX_DEPTH && defaultWorkspacePathPolicy.shouldDescend(resolvedRoot, absolute)) {
          queue.push({ absolute, depth: current.depth + 1 });
        }
      } else if (entry.isFile()) {
        items.push({ path: relative, name: entry.name, kind: "file" });
      }
    }
  }
  return { createdAt: Date.now(), items, truncated: scanned >= MAX_SCANNED_ENTRIES };
}

function searchScore(item: WorkspaceMentionItem, query: string): number | null {
  if (!query) {
    const depth = item.path === "." ? -1 : item.path.split("/").length;
    return depth * 10 + (item.kind === "folder" ? 0 : 2);
  }
  const normalizedQuery = query.toLowerCase().replace(/\\/g, "/").trim();
  const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
  const candidate = item.path.toLowerCase();
  const name = item.name.toLowerCase();
  if (!tokens.every((token) => candidate.includes(token))) return null;
  let score = 100;
  if (name === normalizedQuery) score = 0;
  else if (name.startsWith(normalizedQuery)) score = 5;
  else if (candidate.startsWith(normalizedQuery)) score = 10;
  else if (candidate.includes(`/${normalizedQuery}`)) score = 20;
  else score = 40 + candidate.indexOf(tokens[0] || "");
  return score + Math.min(30, item.path.split("/").length) + (item.kind === "folder" ? 0 : 1);
}

export function listWorkspaceMentions(
  root: string,
  input: unknown,
): { root: string; items: WorkspaceMentionItem[]; truncated: boolean } {
  const query = WorkspaceMentionQuerySchema.parse(input);
  const resolvedRoot = path.resolve(root);
  let cached = indexCache.get(resolvedRoot);
  if (!cached || Date.now() - cached.createdAt > INDEX_TTL_MS) {
    cached = buildWorkspaceIndex(resolvedRoot);
    indexCache.set(resolvedRoot, cached);
  }
  const ranked = cached.items
    .map((item) => ({ item, score: searchScore(item, query.query) }))
    .filter((row): row is { item: WorkspaceMentionItem; score: number } => row.score !== null)
    .sort((a, b) => a.score - b.score || a.item.path.localeCompare(b.item.path, undefined, { sensitivity: "base" }))
    .slice(0, query.limit)
    .map((row) => row.item);
  return { root: resolvedRoot, items: ranked, truncated: cached.truncated };
}

/** Resolve only canonical mentions inserted by the composer: @"relative/path". */
export function extractWorkspaceMentions(task: string, root: string): WorkspaceMentionItem[] {
  const resolvedRoot = path.resolve(root);
  const found = new Map<string, WorkspaceMentionItem>();
  const matcher = /@"([^"\r\n]{1,2000})"/g;
  for (const match of String(task || "").matchAll(matcher)) {
    const raw = String(match[1] || "").trim().replace(/\\/g, "/").replace(/\/+$/, "") || ".";
    const absolute = path.resolve(resolvedRoot, raw);
    if (defaultWorkspacePathPolicy.isExcluded(resolvedRoot, absolute)) continue;
    const relative = normalizedRelative(resolvedRoot, absolute);
    if (!relative) continue;
    try {
      const stat = fs.statSync(absolute);
      const kind = stat.isDirectory() ? "folder" : stat.isFile() ? "file" : null;
      if (!kind) continue;
      found.set(relative.toLowerCase(), {
        path: relative,
        name: relative === "." ? path.basename(resolvedRoot) || resolvedRoot : path.basename(relative),
        kind,
      });
    } catch {
      // A stale/deleted mention remains visible in the user's text but is not
      // promoted to trusted workspace context.
    }
  }
  return [...found.values()];
}


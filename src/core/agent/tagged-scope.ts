import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import type { WorkspaceMentionItem } from "../workspace/mentions";
import { defaultWorkspacePathPolicy } from "../workspace/path-policy";
import { readIdentifiedArtifactSnapshot } from "./delivery-gate";
import type { TaskRunContract } from "./task-controller";

const TEXT_EXT = new Set([
  "md", "markdown", "txt", "json", "html", "htm", "css", "js", "mjs", "cjs",
  "ts", "tsx", "jsx", "svg", "csv", "yml", "yaml", "toml",
]);
const IMAGE_EXT = new Set([
  "jpg", "jpeg", "png", "webp", "gif", "avif", "heic", "tif", "tiff", "bmp", "svg",
]);
const FOLDER_HTML = ["index.html", "index.htm", "app.html", "main.html"];
const MAX_LISTING = 80;
const MAX_FOLDER_DEPTH = 4;
const MAX_SCOPE_CRITERIA = 16;
const MAX_OUTLINE_CHARS = 8_000;
const MAX_PROMPT_CHARS = 28_000;

export interface MarkdownHeading {
  level: number;
  title: string;
  line: number;
}

export interface TaggedScopeChild {
  title: string;
  level: number;
  line: number;
}

export interface TaggedScopeUnit {
  id: string;
  title: string;
  level: number;
  line: number;
  sourcePath: string;
  children: TaggedScopeChild[];
}

export interface TaggedSourcePrefetch {
  path: string;
  kind: "file" | "folder";
  outlineTitle?: string;
  snapshot?: {
    sha256: string;
    charCount: number;
    lineCount: number;
    body: string;
    truncated: boolean;
  };
  listing?: string[];
  listingTruncated?: boolean;
  htmlEntry?: string;
}

export interface TaggedWorkTree {
  sources: TaggedSourcePrefetch[];
  scopes: TaggedScopeUnit[];
}

export function extractMarkdownHeadings(markdown: string): MarkdownHeading[] {
  const headings: MarkdownHeading[] = [];
  const lines = String(markdown || "").split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/^(#{1,6})\s+(.+?)\s*$/);
    if (!match) continue;
    const title = match[2].replace(/\s+#+\s*$/, "").trim();
    if (!title) continue;
    headings.push({ level: match[1].length, title, line: index + 1 });
  }
  return headings;
}

/** Depth-1 headings after an optional document title become scopes; deeper headings are subscopes. */
export function scopesFromHeadings(
  headings: MarkdownHeading[],
  sourcePath: string,
): TaggedScopeUnit[] {
  if (!headings.length) return [];
  const rest =
    headings[0].level === 1 && headings.some((item) => item.level > headings[0].level)
      ? headings.slice(1)
      : headings;
  if (!rest.length) {
    return [{
      id: "S1",
      title: headings[0].title,
      level: headings[0].level,
      line: headings[0].line,
      sourcePath,
      children: [],
    }];
  }
  const scopes: TaggedScopeUnit[] = [];
  for (const heading of rest) {
    const current = scopes[scopes.length - 1];
    if (!current || heading.level <= current.level) {
      scopes.push({
        id: `S${scopes.length + 1}`,
        title: heading.title,
        level: heading.level,
        line: heading.line,
        sourcePath,
        children: [],
      });
      continue;
    }
    if (heading.level <= current.level + 2) {
      current.children.push({
        title: heading.title,
        level: heading.level,
        line: heading.line,
      });
    }
  }
  return scopes;
}

function extensionOf(rel: string): string {
  const base = path.basename(rel);
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? base.slice(dot + 1).toLowerCase() : "";
}

function taggedFolderHtmlEntry(projectRoot: string, folderRel: string): string | undefined {
  const root = path.resolve(projectRoot);
  for (const name of FOLDER_HTML) {
    const rel = folderRel === "." ? name : `${folderRel.replace(/\/+$/, "")}/${name}`;
    const abs = path.resolve(root, rel);
    const within = path.relative(root, abs);
    if (!within || within.startsWith("..") || path.isAbsolute(within)) continue;
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return rel.replace(/\\/g, "/");
    } catch {
      /* skip unreadable candidate */
    }
  }
  return undefined;
}

function listTaggedFolder(
  projectRoot: string,
  folderRel: string,
): { entries: string[]; truncated: boolean } {
  const root = path.resolve(projectRoot);
  const start = path.resolve(root, folderRel === "." ? "." : folderRel);
  const entries: string[] = [];
  const queue: Array<{ absolute: string; depth: number }> = [{ absolute: start, depth: 0 }];
  let truncated = false;
  while (queue.length && entries.length < MAX_LISTING) {
    const current = queue.shift()!;
    let dirents: fs.Dirent[] = [];
    try {
      dirents = fs.readdirSync(current.absolute, { withFileTypes: true });
    } catch {
      continue;
    }
    dirents.sort((left, right) => {
      if (left.isDirectory() !== right.isDirectory()) return left.isDirectory() ? -1 : 1;
      return left.name.localeCompare(right.name, undefined, { sensitivity: "base" });
    });
    for (const dirent of dirents) {
      if (entries.length >= MAX_LISTING) {
        truncated = true;
        break;
      }
      const absolute = path.join(current.absolute, dirent.name);
      if (defaultWorkspacePathPolicy.isExcluded(root, absolute)) continue;
      const relative = path.relative(root, absolute).replace(/\\/g, "/");
      if (!relative || relative.startsWith("..")) continue;
      if (dirent.isDirectory()) {
        entries.push(`${relative}/`);
        if (
          current.depth < MAX_FOLDER_DEPTH &&
          defaultWorkspacePathPolicy.shouldDescend(root, absolute)
        ) {
          queue.push({ absolute, depth: current.depth + 1 });
        }
      } else if (dirent.isFile()) {
        entries.push(relative);
      }
    }
  }
  if (queue.length) truncated = true;
  return { entries, truncated };
}

function readMarkdownHeadingsFromDisk(projectRoot: string, rel: string): MarkdownHeading[] {
  try {
    const abs = path.resolve(projectRoot, rel);
    const root = path.resolve(projectRoot);
    const within = path.relative(root, abs);
    if (!within || within.startsWith("..") || path.isAbsolute(within)) return [];
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return [];
    if (fs.statSync(abs).size > 2_000_000) return [];
    return extractMarkdownHeadings(fs.readFileSync(abs, "utf8"));
  } catch {
    return [];
  }
}

function prefetchFile(projectRoot: string, rel: string): TaggedSourcePrefetch {
  const ext = extensionOf(rel);
  const source: TaggedSourcePrefetch = { path: rel, kind: "file" };
  if (!TEXT_EXT.has(ext)) return source;
  const snap = readIdentifiedArtifactSnapshot(projectRoot, rel, ext === "md" || ext === "markdown" ? 80_000 : 48_000);
  if (!snap) return source;
  source.snapshot = {
    sha256: snap.sha256,
    charCount: snap.charCount,
    lineCount: snap.lineCount,
    body: snap.body,
    truncated: snap.truncated,
  };
  return source;
}

export function prefetchTaggedWorkspace(
  projectRoot: string,
  mentions: WorkspaceMentionItem[],
): TaggedWorkTree {
  const sources: TaggedSourcePrefetch[] = [];
  const scopes: TaggedScopeUnit[] = [];
  for (const mention of mentions || []) {
    const rel = String(mention.path || "").replace(/\\/g, "/").replace(/^\.\//, "").trim();
    if (!rel) continue;
    if (mention.kind === "folder") {
      const listed = listTaggedFolder(projectRoot, rel);
      const htmlEntry = taggedFolderHtmlEntry(projectRoot, rel);
      sources.push({
        path: rel,
        kind: "folder",
        listing: listed.entries,
        listingTruncated: listed.truncated,
        htmlEntry,
      });
      continue;
    }
    const file = prefetchFile(projectRoot, rel);
    const ext = extensionOf(rel);
    if (ext === "md" || ext === "markdown") {
      const headings = readMarkdownHeadingsFromDisk(projectRoot, rel);
      if (headings[0]) file.outlineTitle = headings[0].title;
      const units = scopesFromHeadings(headings, rel);
      for (const unit of units) {
        unit.id = `S${scopes.length + 1}`;
        scopes.push(unit);
      }
    }
    sources.push(file);
  }
  return { sources, scopes };
}

export function taggedHtmlEntries(tree: TaggedWorkTree): string[] {
  return [...new Set(tree.sources.map((source) => source.htmlEntry).filter((item): item is string => !!item))];
}

export function renderTaggedOutline(tree: TaggedWorkTree): string {
  if (!tree.scopes.length) return "";
  return tree.scopes
    .map((scope) => {
      const kids = scope.children.slice(0, 8).map((child) => child.title).join("; ");
      return `- ${scope.id} ${scope.title}${kids ? ` [${kids}]` : ""}`;
    })
    .join("\n")
    .slice(0, MAX_OUTLINE_CHARS);
}

function formatScopeStatement(unit: TaggedScopeUnit): string {
  const kids = unit.children.slice(0, 8).map((child) => child.title).join("; ");
  const from = unit.sourcePath ? `${unit.sourcePath}: ` : "";
  return (kids ? `${from}${unit.title} — ${kids}` : `${from}${unit.title}`).slice(0, 800);
}

export function packTaggedScopes(
  scopes: TaggedScopeUnit[],
  maxPacks = MAX_SCOPE_CRITERIA,
): Array<{ id: string; statement: string; units: TaggedScopeUnit[] }> {
  if (!scopes.length) return [];
  const size = scopes.length <= maxPacks ? 1 : Math.ceil(scopes.length / maxPacks);
  const packs: Array<{ id: string; statement: string; units: TaggedScopeUnit[] }> = [];
  for (let index = 0; index < scopes.length; index += size) {
    const units = scopes.slice(index, index + size);
    packs.push({
      id: `T${packs.length + 1}`,
      units,
      statement: units.map(formatScopeStatement).join(" | ").slice(0, 900),
    });
  }
  return packs;
}

export function applyTaggedWorkToContract(
  contract: TaskRunContract,
  tree: TaggedWorkTree,
  extra?: { identifiedFiles?: string[] },
): TaskRunContract {
  const packs = packTaggedScopes(tree.scopes);
  if (!packs.length) return contract;
  const existingIds = new Set(contract.criteria.map((item) => item.id));
  for (const pack of packs) {
    if (existingIds.has(pack.id)) continue;
    contract.criteria.push({
      id: pack.id,
      kind: "deliverable",
      statement: pack.statement,
      evidenceRequired: [
        "implementation or inspection evidence for this tagged-document scope",
        "honest checkpoint if this slice is out of the current run",
      ],
      status: "unverified",
      evidenceIds: [],
      rationale: "tagged document heading; not yet audited",
      origin: "user",
      required: true,
      acceptableEvidence: ["document", "code", "render", "tool", "semantic-audit"],
    });
    existingIds.add(pack.id);
  }
  const identified = (extra?.identifiedFiles || [])
    .map((item) => String(item || "").replace(/\\/g, "/").trim())
    .filter(Boolean);
  const folders = tree.sources.filter((source) => source.kind === "folder").map((source) => source.path);
  const docs = tree.sources.filter((source) => source.snapshot).map((source) => source.path);
  const current = packs[0];
  const later = packs.length - 1;
  contract.firstMove =
    `Tagged document already host-read${docs.length ? ` (${docs.join(", ")})` : ""}. ` +
    `Work the first unsatisfied tagged scope ${current.id}: ${current.units[0]?.title || current.statement}. ` +
    (identified.length
      ? `Identified files: ${identified.join(", ")}. Prefer edit_file on those files. `
      : "") +
    (folders.length ? `Tagged folders: ${folders.join(", ")}. ` : "") +
    "These paths are already identified; do not search the workspace to rediscover them. " +
    "Stay inside this scope and its subscopes, then continue to the next unverified tagged scope. " +
    "Use delegate_tasks for independent analysis of sibling scopes. " +
    (later > 0
      ? `Do not finish while ${later} later tagged scope${later === 1 ? "" : "s"} remain unverified.`
      : "Do not finish while this tagged scope is unverified.");
  if (!contract.deliverables.length) {
    contract.deliverables = packs.slice(0, 8).map((pack) => pack.statement.slice(0, 360));
  }
  return contract;
}

export function renderTaggedWorkTree(
  tree: TaggedWorkTree,
  opts?: { skipBodyPaths?: string[]; referenceOnly?: boolean },
): string {
  if (!tree.sources.length) return "";
  const skip = new Set((opts?.skipBodyPaths || []).map((item) => item.replace(/\\/g, "/")));
  const packs = packTaggedScopes(tree.scopes);
  const current = packs[0];
  const referenceOnly = opts?.referenceOnly === true;
  const lines: string[] = [
    "## USER-TAGGED WORK TREE (host-prefetched — not a search)",
    "These paths were explicitly tagged. Headings below are the document's own structure.",
    referenceOnly
      ? "This tree is source material for the follow-up. Apply the user ask to the already identified delivery files; do not rediscover the workspace or reopen every tagged heading as a new required delivery."
      : "Work the current unverified tagged scope, then the next; do not skip later scopes.",
    "Use delegate_tasks for independent analysis packages. Do not rediscover these paths with search.",
  ];
  if (current && referenceOnly) {
    lines.push(`Tagged outline is available as source (${packs.map((pack) => pack.id).join(", ")}).`);
  } else if (current) {
    lines.push(
      `Current tagged scope: ${current.id} — ${current.units.map((unit) => unit.title).join(" · ")}`,
    );
    const subs = current.units.flatMap((unit) => unit.children.map((child) => child.title)).slice(0, 12);
    if (subs.length) lines.push(`Subscopes: ${subs.join("; ")}`);
    if (packs.length > 1) {
      lines.push(
        `Later tagged scopes: ${packs.slice(1, 6).map((pack) => pack.id).join(", ")}` +
          (packs.length > 6 ? ` (+${packs.length - 6} more)` : ""),
      );
    }
  }
  let used = lines.join("\n").length;
  for (const source of tree.sources) {
    const block: string[] = [""];
    if (source.kind === "folder") {
      block.push(`### folder: ${JSON.stringify(source.path)}`);
      if (source.htmlEntry) block.push(`HTML entry already identified: ${source.htmlEntry}`);
      const listing = source.listing || [];
      const images = listing.filter((item) => IMAGE_EXT.has(extensionOf(item.replace(/\/$/, ""))));
      const rest = listing.filter((item) => !images.includes(item));
      if (images.length) {
        block.push("Images:");
        block.push(...images.slice(0, 40).map((item) => `- ${item}`));
        if (images.length > 40) block.push(`- (${images.length - 40} more images)`);
      }
      if (rest.length) {
        block.push("Other entries:");
        block.push(...rest.slice(0, 24).map((item) => `- ${item}`));
      }
      if (source.listingTruncated) block.push("- (listing truncated)");
    } else {
      block.push(`### file: ${JSON.stringify(source.path)}`);
      if (source.outlineTitle) block.push(`Title: ${source.outlineTitle}`);
      if (source.snapshot) {
        block.push(
          `sha256: ${source.snapshot.sha256} · ${source.snapshot.charCount} chars · ${source.snapshot.lineCount} lines` +
            (source.snapshot.truncated ? " · truncated for prompt budget" : ""),
        );
        if (referenceOnly) {
          block.push("Body omitted on follow-up; use this path as source if needed. Apply the user ask to the identified delivery files.");
        } else if (!skip.has(source.path) && source.snapshot.body) {
          block.push("-----", source.snapshot.body, "-----");
        } else {
          block.push("Body already present as the identified artifact snapshot.");
        }
      }
    }
    const text = block.join("\n");
    if (used + text.length > MAX_PROMPT_CHARS) {
      lines.push(`\n### ${source.kind}: ${JSON.stringify(source.path)}`, "(prefetch omitted for prompt budget; path remains authoritative)");
      continue;
    }
    used += text.length;
    lines.push(text);
  }
  return lines.join("\n");
}

export function persistTaggedWorkTree(
  projectRoot: string,
  runId: string,
  tree: TaggedWorkTree,
): string {
  const file = path.join(projectRoot, ".clasp", "runs", runId, "tagged-scope.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const safe = {
    sources: tree.sources.map((source) => ({
      ...source,
      snapshot: source.snapshot
        ? { ...source.snapshot, body: undefined, charCount: source.snapshot.charCount }
        : undefined,
    })),
    scopes: tree.scopes,
    sha256: crypto.createHash("sha256").update(JSON.stringify(tree.scopes)).digest("hex"),
  };
  fs.writeFileSync(file, `${JSON.stringify(safe, null, 2)}\n`);
  return file;
}

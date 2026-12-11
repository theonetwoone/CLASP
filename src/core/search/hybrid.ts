import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import type { Registry, ToolResult } from "../tools/registry";
import { defaultWorkspacePathPolicy, workspacePathExclusion } from "../workspace/path-policy";

/** Canonical semantic planes. `evidence` remains a read-compatible legacy
 * cache key; new capsule indexing writes the explicit E plane. */
export type VectorPlane = "capsule" | "B0" | "B1" | "B2" | "B3" | "E" | "evidence" | "metadata" | "archive";

export interface EmbeddingProvider {
  readonly id: string;
  readonly healthy: boolean;
  embed(texts: string[], plane: VectorPlane, role?: "query" | "document" | "mixed"): Promise<number[][]>;
  fingerprint?(): Promise<string>;
  /** When true, the query vector does not depend on plane identity. */
  queryEmbeddingReusableAcrossPlanes?: boolean;
}

export interface HybridSearchOptions {
  getEmbeddingProvider?: (runId?: string) => EmbeddingProvider | undefined;
}

const TEXT_EXT = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".md", ".txt", ".html",
  ".css", ".scss", ".py", ".rs", ".go", ".java", ".kt", ".cs", ".cpp", ".c", ".h",
  ".yaml", ".yml", ".toml", ".xml", ".sql", ".sh", ".ps1", ".cmd",
]);

/** Soft target size for one retrievable section. Deliberately the ingest
 *  chunker's default: one document should have one notion of a section. */
const SECTION_TARGET_CHARS = 2_800;
/**
 * Reciprocal-rank-fusion constant (Cormack et al., 2009).
 *
 * Rank-based fusion is required, not preferred: the lanes' raw scores are not
 * comparable. Lexical is a small integer count of matched features (a token hit,
 * an exact phrase, a symbol declaration, a path hit); semantic is a cosine in
 * [-1, 1]. The previous `lexical + semantic * 8` let semantic dominate at a fixed
 * hand-tuned weight, which is why plan 09 requires rank fusion. Ranking also
 * makes the result insensitive to how many files happen to contain a token.
 */
const RRF_K = 60;
/** Lexical shortlist that is embedded so exact hits stay represented. */
const LEXICAL_SHORTLIST = 80;
/** Cap on zero-overlap sections embedded for the recall lane. */
const SEMANTIC_SEED_CAP = 160;

function tokens(value: string): string[] {
  return [...new Set(value.toLowerCase().match(/[a-z0-9_$.-]{2,}/g) || [])];
}

function cosine(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0, aa = 0, bb = 0;
  const n = a.length;
  for (let i = 0; i < n; i += 1) { dot += a[i] * b[i]; aa += a[i] ** 2; bb += b[i] ** 2; }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
}

/** Character offset of the start of every line, for offset → line mapping. */

function collectFiles(root: string, exactPath?: string): string[] {
  if (exactPath) {
    const target = path.resolve(root, exactPath);
    const boundary = path.resolve(root) + path.sep;
    return target.startsWith(boundary) && workspacePathExclusion(root, target) !== "clasp-store" && fs.statSync(target, { throwIfNoEntry: false })?.isFile() ? [target] : [];
  }
  const out: string[] = [];
  const queue = [root];
  while (queue.length && out.length < 4_000) {
    const dir = queue.shift()!;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.name.startsWith(".") && entry.name !== ".env.example") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (defaultWorkspacePathPolicy.shouldDescend(root, full)) queue.push(full); continue; }
      if (!entry.isFile() || !TEXT_EXT.has(path.extname(entry.name).toLowerCase())) continue;
      try { if (fs.statSync(full).size <= 2_000_000) out.push(full); } catch { /* raced */ }
    }
  }
  return out;
}

interface Section {
  path: string;
  startLine: number;
  endLine: number;
  text: string;
  lexical: number;
  semantic: number;
  /** 1-based rank in the lexical lane, or 0 when the lane does not list it. */
  lexRank: number;
  /** 1-based rank in the semantic lane, or 0 when it was not embedded/scored. */
  semRank: number;
  /** Fused rank score (sum of reciprocal lane ranks). */
  fused: number;
}

/**
 * Sections of one file, cut at the file's own boundaries.
 *
 * A fixed 80-line stride produced arbitrary, overlapping windows: two adjacent
 * windows could both match and both be returned, spending result slots on the
 * same region, and a boundary could fall inside a declaration. The ingest
 * chunker is not reused here because a body block that it splits into pieces
 * reports the whole block's offsets for every piece, so the line range a caller
 * would reopen is not the text it was shown. Line provenance has to be exact:
 * `source://` reopening re-reads that range and hash-checks it.
 *
 * The rule is the same one the ingest chunker uses — a section ends only at a
 * blank line, fenced blocks stay atomic, and sections merge up to a size budget —
 * with the range tracked directly so the indexed text is exactly the slice.
 */
function sectionsOfFile(file: string, body: string): Array<Omit<Section, "lexRank" | "semRank" | "fused">> {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const out: Array<Omit<Section, "lexRank" | "semRank" | "fused">> = [];
  let buffer = false;
  let startLine = 1;
  let chars = 0;
  let fence: string | null = null;
  const flush = (endLine: number) => {
    if (buffer && endLine >= startLine) {
      const text = lines.slice(startLine - 1, endLine).join("\n");
      if (text.trim()) out.push({ path: file, startLine, endLine, text, lexical: 0, semantic: 0 });
    }
    buffer = false;
    chars = 0;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) fence = fence ? (fenceMatch[1][0] === fence ? null : fence) : fenceMatch[1][0];
    if (!trimmed && !fence) {
      // A blank line is the only place a section may end.
      if (buffer && chars >= SECTION_TARGET_CHARS) flush(i);
      continue;
    }
    if (!buffer) startLine = i + 1;
    buffer = true;
    chars += line.length + 1;
    // One block can exceed the budget on its own (a minified file, a long
    // unbroken listing). Only then is a section cut mid-block, at a line
    // boundary, so the slice stays exact.
    if (!fence && chars >= SECTION_TARGET_CHARS * 1.5) flush(i + 1);
  }
  if (buffer) flush(lines.length);
  return out;
}

/**
 * Which zero-overlap sections get embedded.
 *
 * The recall lane exists so a conceptually related passage can surface without a
 * single shared token. Two things used to make that impossible: only a file's
 * opening section or a section beginning with a declaration was eligible, so a
 * relevant passage in the middle of a file was unreachable no matter how close
 * it was in meaning; and the eligible set was cut by hashing `query:path:line`,
 * so coverage was decided by a lottery.
 *
 * Selection is now structural and deterministic: every section is eligible, the
 * opening section of each file is taken first (it is the overview a reader would
 * use), then one further section per file in rotation, so the embedding budget
 * spreads across files instead of exhausting itself on the first ones.
 */
function selectSemanticSeeds(seeds: Section[], cap: number): Section[] {
  const byFile = new Map<string, Section[]>();
  for (const seed of seeds) {
    const list = byFile.get(seed.path);
    if (list) list.push(seed);
    else byFile.set(seed.path, [seed]);
  }
  const perFile = [...byFile.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, list]) => list.sort((a, b) => a.startLine - b.startLine));
  const out: Section[] = [];
  for (let round = 0; out.length < cap; round += 1) {
    let placed = false;
    for (const list of perFile) {
      if (round >= list.length) continue;
      out.push(list[round]);
      placed = true;
      if (out.length >= cap) break;
    }
    if (!placed) break;
  }
  return out;
}

/** Fuse lanes by reciprocal rank so no lane wins on score scale alone. */
function fuseByRank(sections: Section[]): void {
  for (const section of sections) {
    section.fused =
      (section.lexRank > 0 ? 1 / (RRF_K + section.lexRank) : 0) +
      (section.semRank > 0 ? 1 / (RRF_K + section.semRank) : 0);
  }
}

interface SourceRefRecord { path: string; startLine: number; endLine: number; sha256: string; }

function sourceRefFile(root: string, runId: string): string {
  return path.join(root, ".clasp", "runs", runId.replace(/[^a-zA-Z0-9._-]/g, "_"), "source-refs.json");
}

interface SourceRefRead {
  refs: Record<string, SourceRefRecord>;
  /** Non-null when the file exists but could not be read as a source-ref store.
   *  The distinction matters: a missing file is a normal first use, whereas an
   *  unreadable one means real handles are at stake and must not be overwritten. */
  damaged: string | null;
}

function readSourceRefs(root: string, runId: string): SourceRefRead {
  const file = sourceRefFile(root, runId);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (!fs.existsSync(file)) return { refs: {}, damaged: null };
    return { refs: {}, damaged: `unreadable: ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { refs: {}, damaged: "not a JSON object" };
    }
    return { refs: parsed as Record<string, SourceRefRecord>, damaged: null };
  } catch {
    return { refs: {}, damaged: "invalid JSON" };
  }
}

/** Merge new handles into the run's store. A store that could not be read is moved
 *  aside (never silently replaced) so the handles already handed to the model stay
 *  recoverable, and the caller can tell the run what happened. */
function persistSourceRefs(
  root: string,
  runId: string,
  additions: Record<string, SourceRefRecord>,
): { repaired: string | null } {
  const file = sourceRefFile(root, runId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const previous = readSourceRefs(root, runId);
  let repaired: string | null = null;
  if (previous.damaged) {
    const sidecar = `${file}.damaged-${Date.now()}`;
    try {
      fs.renameSync(file, sidecar);
      repaired = `${previous.damaged}; previous store kept as ${path.basename(sidecar)}`;
    } catch {
      repaired = previous.damaged;
    }
  }
  const merged = { ...previous.refs, ...additions };
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(merged, null, 2));
  fs.renameSync(temp, file);
  return { repaired };
}

function reopenSourceRef(root: string, runId: string, value: string): ToolResult {
  const id = value.replace(/^source:\/\//, "").trim();
  if (!/^[a-f0-9]{16}$/i.test(id)) return { ok: false, output: "", error: "invalid source reference" };
  const record = readSourceRefs(root, runId).refs[id];
  if (!record) return { ok: false, output: "", error: `unknown source reference source://${id}` };
  const absolute = path.resolve(root, record.path);
  const boundary = path.resolve(root) + path.sep;
  if (!absolute.startsWith(boundary)) return { ok: false, output: "", error: "source reference escaped workspace" };
  if (defaultWorkspacePathPolicy.isExcluded(root, absolute)) return { ok: false, output: "", error: "source reference points into excluded history/internal data" };
  try {
    const lines = fs.readFileSync(absolute, "utf8").split(/\r?\n/);
    const text = lines.slice(record.startLine - 1, record.endLine).join("\n");
    const current = crypto.createHash("sha256").update(text).digest("hex");
    return {
      ok: true,
      output: `source://${id} ${record.path}:${record.startLine}-${record.endLine}${current === record.sha256 ? "" : " [source changed since indexing]"}\n${text}`,
      data: { ref: `source://${id}`, ...record, currentSha256: current, changed: current !== record.sha256 },
    };
  } catch (error) {
    return { ok: false, output: "", error: error instanceof Error ? error.message : String(error) };
  }
}

async function search(root: string, runId: string, query: string, exactPath: string | undefined, limit: number, embeddings?: EmbeddingProvider): Promise<ToolResult> {
  const qTokens = tokens(query);
  const sections: Section[] = [];
  const semanticSeeds: Section[] = [];
  for (const file of collectFiles(root, exactPath)) {
    let body = "";
    try { body = fs.readFileSync(file, "utf8"); } catch { continue; }
    for (const plain of sectionsOfFile(file, body)) {
      const hay = `${path.relative(root, file)}\n${plain.text}`.toLowerCase();
      const matched = qTokens.filter((token) => hay.includes(token)).length;
      const exact = query.trim() && hay.includes(query.trim().toLowerCase()) ? 4 : 0;
      const symbol = qTokens.some((t) => new RegExp(`\\b(class|function|interface|type|const)\\s+${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(plain.text)) ? 2 : 0;
      const pathScore = qTokens.filter((token) => path.relative(root, file).toLowerCase().includes(token)).length * 1.5;
      const lexical = matched + exact + symbol + pathScore;
      const section: Section = { ...plain, lexical, semantic: 0, lexRank: 0, semRank: 0, fused: 0 };
      if (lexical > 0 || exactPath) sections.push(section);
      else semanticSeeds.push(section);
    }
  }
  // Lexical lane: rank every candidate, so a lane's rank is a property of the
  // candidate set rather than a hand-tuned weight applied to an integer count.
  [...sections]
    .sort((a, b) => b.lexical - a.lexical || a.path.localeCompare(b.path) || a.startLine - b.startLine)
    .forEach((section, index) => { section.lexRank = index + 1; });
  let semanticCoverage = false;
  if (embeddings?.healthy && semanticSeeds.length) {
    try {
      // Lexical hits stay represented, while the recall lane gives embeddings a
      // chance to recover conceptually related text with zero shared keywords.
      const candidates = [
        ...sections.slice(0, LEXICAL_SHORTLIST),
        ...selectSemanticSeeds(semanticSeeds, SEMANTIC_SEED_CAP),
      ].filter((section, index, all) => all.indexOf(section) === index);
      if (!candidates.length) throw new Error("no indexable text sections");
      const [[queryVector], vectors] = await Promise.all([embeddings.embed([query], "metadata", "query"), embeddings.embed(candidates.map((s) => s.text), "evidence", "document")]);
      candidates.forEach((section, i) => { section.semantic = cosine(queryVector, vectors[i] || []); });
      // Semantic lane: only the sections that were embedded and scored.
      candidates
        .filter((section) => section.semantic > 0)
        .sort((a, b) => b.semantic - a.semantic || a.path.localeCompare(b.path) || a.startLine - b.startLine)
        .forEach((section, index) => { section.semRank = index + 1; });
      for (const section of candidates) {
        // A candidate that scored zero in both lanes is not evidence of anything
        // and must not occupy a result slot: it would be returned as a "match"
        // that matched nothing.
        if (section.semantic > 0 && !sections.includes(section)) sections.push(section);
      }
      semanticCoverage = true;
    } catch { semanticCoverage = false; }
  }
  fuseByRank(sections);
  const ranked = [...sections]
    .filter((section) => section.fused > 0)
    .sort((a, b) => b.fused - a.fused || a.path.localeCompare(b.path) || a.startLine - b.startLine)
    .slice(0, limit);
  const refs: Record<string, SourceRefRecord> = {};
  const lines = [
    `semantic coverage: ${semanticCoverage ? `active (${embeddings!.id})` : "reduced — lexical/path/symbol fallback"} · fusion: rrf-lexical-semantic`,
    ...ranked.map((s, index) => {
      const rel = path.relative(root, s.path).replace(/\\/g, "/");
      const sha256 = crypto.createHash("sha256").update(s.text).digest("hex");
      const digest = crypto.createHash("sha256").update(`${rel}:${s.startLine}:${s.endLine}:${sha256}`).digest("hex").slice(0, 16);
      refs[digest] = { path: rel, startLine: s.startLine, endLine: s.endLine, sha256 };
      const preview = s.text.replace(/\s+/g, " ").slice(0, 360);
      const lanes = `lex=${s.lexical}${s.lexRank ? `#${s.lexRank}` : ""} sem=${s.semantic.toFixed(3)}${s.semRank ? `#${s.semRank}` : ""}`;
      return `${index + 1}. source://${digest} ${rel}:${s.startLine}-${s.endLine} rrf=${s.fused.toFixed(5)} ${lanes}\n   ${preview}`;
    }),
  ];
  const persisted = Object.keys(refs).length ? persistSourceRefs(root, runId, refs) : { repaired: null };
  if (persisted.repaired) {
    lines.push(
      `WARNING: the run's source reference store was ${persisted.repaired}. ` +
        "source:// handles issued earlier in this run may no longer reopen; re-run this search to rebuild them.",
    );
  }
  if (!ranked.length) lines.push("No matching source sections.");
  return {
    ok: true,
    output: lines.join("\n"),
    data: {
      reducedSemanticCoverage: !semanticCoverage,
      resultCount: ranked.length,
      fusion: "rrf-lexical-semantic",
      sourceRefStoreRepaired: persisted.repaired,
    },
  };
}

export function registerSemanticSearchTool(registry: Registry, options: HybridSearchOptions = {}): void {
  registry.register({
    name: "semantic_search",
    description: "Hybrid workspace retrieval using exact path, symbols, lexical matches, and optional managed embeddings. Returns stable source sections; visibly reports lexical fallback.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Concept, symbol, or exact text to retrieve." },
        ref: { type: "string", description: "Stable source:// reference returned by an earlier search." },
        path: { type: "string", description: "Optional exact project-relative file." },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      },
      anyOf: [{ required: ["query"] }, { required: ["ref"] }, { required: ["path"] }],
    },
    handler: async (args, ctx) => args.ref
      ? reopenSourceRef(ctx.root, ctx.runId, String(args.ref))
      : search(ctx.root, ctx.runId, String(args.query || ""), args.path ? String(args.path) : undefined, Math.max(1, Math.min(20, Number(args.limit || 8))), options.getEmbeddingProvider?.(ctx.runId)),
    toolsets: ["core", "fs"],
    tier: "read",
  });
}

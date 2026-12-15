import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import type { ToolResultContent } from "../providers/types";
import { contentText } from "../providers/content";
import { ToolResultContentSchema } from "../providers/content-schema";
import type { EvidenceKind } from "./contracts";
import { parseCorpusAddress, resolveCorpusAddress } from "../media/corpus-address";
import { declaredEvidenceKindsOf, type ToolEvidenceType } from "../tools/tool-classes";

/**
 * The evidence KIND of one tool call.
 *
 * TWO SOURCES, ONE ANSWER, AND THE RULE FOR CHOOSING IS STRICTLY ADDITIVE:
 *
 *   1. WHAT THE TOOL DECLARED (`semantics.evidenceType`, via `declaredEvidenceKindsOf`, which carries the
 *      revert switch) — the tool's own statement about what it produces. The first declared value that
 *      names a kernel `EvidenceKind` is the candidate; a tool that declares several leads with the one it
 *      considers primary, which is why the order is read rather than sorted.
 *   2. THE NAME LIST BELOW, unchanged — what the tool's kind was BEFORE this reader existed.
 *
 * The declared candidate wins ONLY WHEN THE NAME LIST HAS NOTHING BETTER TO SAY (`tool`, the fallback of
 * the fallback). That is what keeps the change additive at the byte level: a tool that already recorded
 * `code` (every `read_file`), `browser-state` (`browse_page`), `test` (`run_tests`) or `render`
 * (`verify_ui`) records exactly the same kind as before, and no stored evidence is silently relabelled.
 * A tool that declared nothing — or whose whole record normalizes to `["tool"]` — is unchanged by
 * construction, because `tool` is what it would have recorded anyway.
 *
 * The one row this moves is the row this increment is about: `verify_states` declares
 * `["render","browser-state"]`, the name list has nothing for it, so it recorded `tool` and now records
 * `render` — which is what `render-evidence-refs.resolveRenderEvidenceRefs` reads to find a run's
 * pixels. `judge_artifact` records `semantic-audit` for the same reason.
 */
const DECLARED_TO_KERNEL_EVIDENCE_KIND: Partial<Record<ToolEvidenceType, EvidenceKind>> = {
  source: "source",
  code: "code",
  test: "test",
  render: "render",
  // A tool cannot declare `browser-action` (that value exists only in `EvidenceKind`); an interaction
  // trace is declared as `browser-state`, which is the kernel kind it is recorded under.
  "browser-state": "browser-state",
  document: "document",
  "semantic-audit": "semantic-audit",
  tool: "tool",
};

export function evidenceKindForTool(
  tool: string, declaredKinds?: ToolEvidenceType[], content?: ToolResultContent,
): EvidenceKind {
  // A raster read is a document, not source code or a new render. A
  // desktop action or a UI Automation tree alone contains no pixels.
  if (tool === "read_file" && content?.parts.some(part =>
    part.type === "image" || (part.type === "resource" && part.mime?.startsWith("image/")))) return "document";
  if (tool === "desktop_inspect") {
    return content?.parts.some(part => part.type === "image" && !!part.image.data) ? "render" : "tool";
  }
  const byName = evidenceKindForToolName(tool);
  // `tool` is the name list's own "nothing better to say": only then may a declaration improve it.
  if (byName !== "tool") return byName;
  for (const declared of declaredKinds ?? []) {
    const mapped = DECLARED_TO_KERNEL_EVIDENCE_KIND[declared];
    if (mapped && mapped !== "tool") return mapped;
  }
  return byName;
}

/** The pre-existing name list, kept verbatim as the fallback (see `evidenceKindForTool`). */
function evidenceKindForToolName(tool: string): EvidenceKind {
  const name = String(tool || "");
  if (
    name === "write_file" || name === "edit_file" || name === "read_file" ||
    name === "read_files" || name === "list_files" || name === "search_files" ||
    name === "semantic_search"
  ) return "code";
  if (name === "run_tests") return "test";
  if (name === "inspect_artifact" || name === "verify_ui" || name === "visual_before_capture") return "render";
  if (name === "browse_page") return "browser-state";
  if (name === "ingest" || name === "ingest_note" || name === "capsule_ingest") return "source";
  if (name === "sensor:mutation_state") return "tool";
  return "tool";
}

const SAFE_ID = /^[a-zA-Z0-9._-]+$/;

/**
 * Bodies at or under this size are served by reading the file whole (simple, and the
 * normal case for a retained output). Larger bodies are served by a line window, so a
 * multi-MB ingested source does not have to be materialised just to show 200 lines.
 */
const EVIDENCE_FULL_READ_MAX_BYTES = 1024 * 1024;

/** SHA-256 of a file, read in chunks so a large retained body is never held whole. */
function sha256File(file: string): string {
  const hash = crypto.createHash("sha256");
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* best effort */
    }
  }
  return hash.digest("hex");
}

/**
 * The same lines `readFileSync(file, "utf8").split(/\r?\n/)` would yield for the
 * requested 1-based window, without holding the whole body.
 *
 * `total` counts with the same `split()` semantics (a trailing newline yields one more,
 * empty, element), so the returned header string is byte-identical to the old reader.
 */
function readLineWindow(
  file: string,
  startLine: number,
  endLine: number,
): { total: number; lines: string[] } {
  const from = Math.max(1, Math.floor(startLine));
  const requested = Math.max(1, Math.floor(endLine) - from + 1);
  const windowStart = from - 1;
  const collected: string[] = [];
  let newlines = 0;
  let carry = Buffer.alloc(0);
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
  try {
    const buffer = Buffer.allocUnsafe(256 * 1024);
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      const chunk = read === buffer.length ? buffer : buffer.subarray(0, read);
      let combined = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let newline = combined.indexOf(0x0a);
      while (newline !== -1) {
        const lineIndex = newlines;
        if (lineIndex >= windowStart && collected.length < requested) {
          const end = newline > 0 && combined[newline - 1] === 0x0d ? newline - 1 : newline;
          collected.push(combined.subarray(0, end).toString("utf8"));
        }
        newlines += 1;
        combined = combined.subarray(newline + 1);
        newline = combined.indexOf(0x0a);
      }
      carry = Buffer.from(combined);
    }
    // A non-empty remainder is the final, unterminated line (split() still yields it).
    if (carry.length) {
      const lineIndex = newlines;
      if (lineIndex >= windowStart && collected.length < requested) {
        const end = carry[carry.length - 1] === 0x0d ? carry.length - 1 : carry.length;
        collected.push(carry.subarray(0, end).toString("utf8"));
      }
    } else if (newlines > 0 || windowStart === 0) {
      /**
       * The file ends with a newline (or is empty), so `split()` yields one final empty
       * element. It is a real line as far as the old reader's window is concerned: a
       * window that reaches the last line must include it to stay byte-identical.
       */
      if (newlines >= windowStart && collected.length < requested) collected.push("");
    }
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* best effort */
    }
  }
  // split() always yields at least one element (newlines + 1), including the "" after
  // a trailing newline and the "" of an empty file.
  const total = newlines + 1;
  const to = Math.min(total, Math.max(from, Math.floor(endLine)));
  return { total, lines: collected.slice(0, Math.max(0, to - windowStart)) };
}


export interface StoredEvidence {
  ref: string;
  path: string;
  chars: number;
  sha256: string;
}

export interface EvidencePutOpts {
  kind?: string;
  supersedes?: string;
}

export interface ResolvedEvidence {
  ref: string;
  exists: boolean;
  kind?: string;
  checksumValid?: boolean;
  supersededBy?: string;
}

interface EvidenceMeta {
  sha256: string;
  kind?: string;
  supersedes?: string;
}

/** Durable, reopenable tool/source bodies. Model context carries the reference, not a lossy copy. */
export class EvidenceStore {
  constructor(private readonly root: string, private readonly runId: string) {}

  private dir(): string {
    return path.join(this.root, ".clasp", "runs", this.runId, "evidence");
  }

  put(id: string, body: string, opts?: EvidencePutOpts): StoredEvidence {
    if (!SAFE_ID.test(id) || !SAFE_ID.test(this.runId)) throw new Error("invalid evidence id");
    const sha256 = crypto.createHash("sha256").update(body).digest("hex");
    const dir = this.dir();
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `${id}.txt`);
    const temp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temp, body, "utf8");
    fs.renameSync(temp, target);
    const meta: EvidenceMeta = { sha256, ...(opts?.kind ? { kind: opts.kind } : {}), ...(opts?.supersedes ? { supersedes: opts.supersedes } : {}) };
    fs.writeFileSync(path.join(dir, `${id}.meta.json`), JSON.stringify(meta));
    return { ref: `evidence://${this.runId}/${id}`, path: target, chars: body.length, sha256 };
  }

  putContent(tool: string, content: ToolResultContent, opts?: EvidencePutOpts): StoredEvidence {
    const body = JSON.stringify({ schemaVersion: 1, content });
    const digest = crypto.createHash("sha256").update(body).digest("hex");
    return this.put(`typed-${tool.replace(/[^a-zA-Z0-9._-]/g, "-")}-${digest.slice(0, 24)}`, body, {
      kind: opts?.kind || evidenceKindForTool(tool, undefined, content),
      ...(opts?.supersedes ? { supersedes: opts.supersedes } : {}),
    });
  }

  readContent(ref: string, partIndex?: number, imageRegion = false): ToolResultContent | undefined {
    const match = /^evidence:\/\/([a-zA-Z0-9._-]+)\/(typed-[a-zA-Z0-9._-]+)$/.exec(ref.trim());
    if (!match) return undefined;
    if (match[1] === "." || match[1] === "..") throw new Error("invalid evidence run");
    const body = fs.readFileSync(path.join(this.root, ".clasp", "runs", match[1], "evidence", `${match[2]}.txt`), "utf8");
    const expected = /-([a-f0-9]{24})$/.exec(match[2])?.[1];
    if (expected !== crypto.createHash("sha256").update(body).digest("hex").slice(0, 24)) throw new Error("typed evidence checksum mismatch; original preserved");
    const stored = JSON.parse(body);
    if (stored.schemaVersion !== 1 || !Array.isArray(stored.content?.parts) || !Array.isArray(stored.content?.evidenceRefs)) throw new Error("invalid typed evidence; original preserved");
    const content = ToolResultContentSchema.parse(stored.content);
    if (imageRegion) {
      // Indices address the complete ordered result, including text and
      // resources. Never silently crop a different image from the one requested.
      const indices = content.parts.flatMap((part, i) => part.type === "image" ? [i] : []);
      if (!indices.length) throw Error("No image pixels retained in this result. A resource link or text receipt alone cannot supply a crop.");
      if (partIndex === undefined && indices.length > 1 || partIndex !== undefined && !indices.includes(partIndex)) {
        throw Error("Select one retained image with partIndex. Image partIndex values in this result: " +
          indices.slice(0, 24).join(", ") + (indices.length > 24 ? " …" : "."));
      }
    }
    if (partIndex !== undefined && (!Number.isInteger(partIndex) || partIndex < 0 || partIndex >= content.parts.length)) throw new Error("partIndex is outside this result");
    return { ...content, evidenceRefs: [...new Set([...content.evidenceRefs, ref])],
      ...(partIndex === undefined ? {} : { parts: [content.parts[partIndex]], structuredContent: undefined }) };
  }

  read(ref: string, startLine = 1, endLine = startLine + 199): string {
    const match = /^evidence:\/\/([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+)$/.exec(ref.trim());
    if (!match) throw new Error("invalid evidence reference");
    const [, runId, id] = match;
    const target = path.resolve(this.root, ".clasp", "runs", runId, "evidence", `${id}.txt`);
    const evidenceRoot = path.resolve(this.root, ".clasp", "runs") + path.sep;
    if (!target.startsWith(evidenceRoot)) throw new Error("evidence reference escaped its store");
    /**
     * A large retained body is served by its line window, not by parsing the whole file.
     * `read(ref)` asks for 200 lines by default; a 20 MB source used to be read whole,
     * split into every line, and then 200 of them were returned. The window reader keeps
     * the exact same output (header included) while holding one chunk plus the window.
     */
    let size = 0;
    try {
      size = fs.statSync(target).size;
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error));
    }
    if (size > EVIDENCE_FULL_READ_MAX_BYTES) {
      const windowed = readLineWindow(target, startLine, endLine);
      const from = Math.max(1, Math.floor(startLine));
      const to = Math.min(windowed.total, Math.max(from, Math.floor(endLine)));
      return [`${ref} lines ${from}-${to} of ${windowed.total}`, ...windowed.lines].join("\n");
    }
    const lines = fs.readFileSync(target, "utf8").split(/\r?\n/);
    const from = Math.max(1, Math.floor(startLine));
    const to = Math.min(lines.length, Math.max(from, Math.floor(endLine)));
    return [`${ref} lines ${from}-${to} of ${lines.length}`, ...lines.slice(from - 1, to)].join("\n");
  }

  resolveAll(refs: string[]): ResolvedEvidence[] {
    const dir = this.dir();
    const superseders = new Map<string, string>();
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith(".meta.json")) continue;
        const id = name.slice(0, -".meta.json".length);
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as EvidenceMeta;
          if (meta.supersedes) superseders.set(meta.supersedes, `evidence://${this.runId}/${id}`);
        } catch { /* skip damaged meta; the original body remains */ }
      }
    } catch { /* no evidence dir yet */ }
    return refs.map((ref) => this.resolveOne(ref, superseders));
  }

  private resolveOne(ref: string, superseders: Map<string, string>): ResolvedEvidence {
    const match = /^evidence:\/\/([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+)$/.exec(String(ref || "").trim());
    if (!match) return { ref, exists: false };
    const [, runId, id] = match;
    const target = path.resolve(this.root, ".clasp", "runs", runId, "evidence", `${id}.txt`);
    const evidenceRoot = path.resolve(this.root, ".clasp", "runs") + path.sep;
    if (!target.startsWith(evidenceRoot) || !fs.existsSync(target)) return { ref, exists: false };
    let kind: string | undefined;
    // Deliberately left undefined until a digest has actually been compared.
    // Defaulting to true meant a missing or damaged meta file - where there is no
    // checksum to check against at all - reported integrity that nothing verified,
    // and loop.ts admits evidence on `checksumValid === true`. EvidenceMeta.sha256
    // is required and the writer always sets it, so this only affects foreign or
    // damaged metadata; core-kernel.ts treats only an explicit false as damaged,
    // so that path is unchanged.
    let checksumValid: boolean | undefined;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(path.dirname(target), `${id}.meta.json`), "utf8")) as EvidenceMeta;
      kind = meta.kind;
      if (meta.sha256) {
        // Chunked digest: resolveAll runs on every finish attempt, and hashing a large
        // body by reading it whole allocated the whole body per admitted evidence ref.
        const actual = sha256File(target);
        checksumValid = actual === meta.sha256;
      }
    } catch {
      const typed = /-([a-f0-9]{24})$/.exec(id)?.[1];
      if (typed) {
        try {
          checksumValid = typed === sha256File(target).slice(0, 24);
        } catch { checksumValid = false; }
      }
    }
    return {
      ref,
      exists: true,
      kind,
      checksumValid,
      supersededBy: superseders.get(ref),
    };
  }
}

export function registerEvidenceTool(registry: import("../tools/registry").Registry): void {
  registry.register({
    name: "evidence_open",
    description:
      "Reopen a stable reference by line range instead of asking a tool to repeat a large result. " +
      "evidence:// refs reopen this or an earlier run's retained tool output. " +
      "ingest://<hash> refs reopen the retained SOURCE behind an ingest (the hash is the one a capsule carries): " +
      "the bare ref returns the source identity plus a bounded index — chunks (address, heading) for a chunked " +
      "source, grounded excerpts for a job-lane source — #chunk=<n> returns one chunk's exact retained text, " +
      "#chars=<a>-<b> an exact character range, and #excerpt=<id> one grounded excerpt. This is how a capsule is " +
      "checked against the source text it came from without re-reading the source.",
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string", description: "evidence://… from a tool result, or ingest://<corpusHash>[#chunk=<n>|#chars=<a>-<b>]" },
        startLine: { type: "integer", minimum: 1 },
        endLine: { type: "integer", minimum: 1 },
        partIndex: { type: "integer", minimum: 0, description: "For typed results, reopen one zero-based ordered part (including image/audio) without replaying the tool." },
        region: { type: "array", items: { type: "number", minimum: 0, maximum: 100 }, minItems: 4, maxItems: 4,
          description: "Optional image detail from retained pixels. [left, top, right, bottom] as percentages from top left. Choose partIndex for multiple images. Example [50,0,100,50] for upper right." },
      },
      required: ["ref"],
    },
    handler: async (args, ctx) => {
      const address = parseCorpusAddress(String(args.ref || ""));
      if (args.region !== undefined && (address || args.startLine !== undefined || args.endLine !== undefined)) {
        return {ok:false, output:"", error:"Use region on one retained image reference without a line range."};
      }
      if (address) {
        const resolved = resolveCorpusAddress(ctx.root, address);
        if (!resolved.ok) return { ok: false, output: "", error: resolved.error, data: resolved.data };
        const lines = resolved.output.split("\n");
        const from = Math.max(1, Number(args.startLine || 1));
        const to = args.endLine === undefined ? lines.length : Math.max(from, Number(args.endLine));
        const windowed = from > 1 || to < lines.length;
        return {
          ok: true,
          output: windowed
            ? `${resolved.output.split("\n").slice(0, 3).join("\n")}\n(line window ${from}-${to} of ${lines.length})\n\n${lines
                .slice(from - 1, to)
                .join("\n")}`
            : resolved.output,
          data: { ...(resolved.data || {}), kind: resolved.kind, lineWindow: windowed ? { from, to, of: lines.length } : undefined },
        };
      }
      try {
        const typed = new EvidenceStore(ctx.root, ctx.runId).readContent(String(args.ref), args.partIndex === undefined ? undefined : Number(args.partIndex), args.region !== undefined);
        if (args.region !== undefined) {
          if (!typed) throw Error("region requires a retained image evidence reference. Use the typed image ref from a result. For a current-run artifact in .clasp/shots, read_file on its exact screenshot path supplies the image ref.");
          const { inspectImageRegion } = await import("../media/evidence-region");
          const detail = await inspectImageRegion(typed, args.region, ctx.signal, ctx.getVisionBudget?.());
          return { ok: true, output: contentText(detail), content: detail };
        }
        if (!typed && args.partIndex !== undefined) throw Error("partIndex requires a typed evidence ref. Omit partIndex to read a text receipt by line range.");
        if (typed) return { ok: true, output: contentText(typed), content: typed };
        const output = new EvidenceStore(ctx.root, ctx.runId).read(
          String(args.ref),
          Number(args.startLine || 1),
          Number(args.endLine || 200),
        );
        return { ok: true, output };
      } catch (error) {
        return { ok: false, output: "", error: error instanceof Error ? error.message : String(error) };
      }
    },
    toolsets: ["core"],
    tier: "read",
  });
}

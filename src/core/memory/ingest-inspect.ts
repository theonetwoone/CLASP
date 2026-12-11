import * as fs from "fs";
import * as path from "path";
import * as readline from "readline";
import { z } from "zod";
import { loadIngestJob } from "./ingest-job";

export const IngestInspectSchema = z.object({ jobId: z.string().min(1), sourceId: z.string().min(1),
  sectionOffset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(50).default(10) }).strict();
export async function inspectIngestSource(root: string, input: unknown) {
  const args = IngestInspectSchema.parse(input);
  const job = loadIngestJob(root, args.jobId);
  const source = job?.sources.find(item => item.id === args.sourceId);
  if (!job || !source) throw new Error("ingest source not found in this job");
  const canonical = source.canonical;
  const sections: unknown[] = [];
  const confined = (file: string) => {
    const base = fs.realpathSync(path.join(root, ".clasp"));
    const resolved = fs.realpathSync(file);
    const relative = path.relative(base, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("source inspection reference escapes retained CLASP evidence");
    return resolved;
  };
  if (canonical?.sectionIndexPath?.endsWith(".jsonl")) {
    const lines = readline.createInterface({ input: fs.createReadStream(confined(canonical.sectionIndexPath), { encoding: "utf8" }), crlfDelay: Infinity });
    let index = 0;
    try {
      for await (const line of lines) {
        if (index >= args.sectionOffset && line.trim()) {
          const metadata = JSON.parse(line);
          const file = confined(path.join(path.dirname(canonical.sectionIndexPath), `section-${index}.json`));
          sections.push({ ...metadata, ...JSON.parse(fs.readFileSync(file, "utf8")) });
          if (sections.length >= args.limit) break;
        }
        index++;
      }
    } finally { lines.close(); }
  } else if (canonical?.blocksPath) {
    const blocks = JSON.parse(fs.readFileSync(confined(canonical.blocksPath), "utf8"));
    if (!Array.isArray(blocks)) throw new Error("canonical source block index needs repair");
    sections.push(...blocks.slice(args.sectionOffset, args.sectionOffset + args.limit));
  } else if (canonical) sections.push(...canonical.sections.slice(args.sectionOffset, args.sectionOffset + args.limit));
  return { jobId: job.id, source: { id: source.id, source: source.source, state: source.state, modality: source.modality,
    coverage: source.coverage, gap: source.unresolvedGap || source.error, placement: source.placement, notebookHash: source.notebookHash,
    inventory: source.inventory, acquisitionRef: source.acquisitionRef },
    canonical: canonical ? { contentPath: canonical.contentPath, hash: canonical.contentHash, byteLength: canonical.byteLength,
      extraction: canonical.extraction, sectionCount: canonical.sectionCount ?? canonical.sections.length } : undefined,
    sections, sectionOffset: args.sectionOffset, nextOffset: args.sectionOffset + sections.length,
  };
}

// Durable, run-scoped research notebook for source ingestion.
// The model records meaning while each coverage pack is live; compaction may
// discard the bulky pack afterwards without discarding its analysis.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

export type IngestObservationKind =
  | "context"
  | "concept"
  | "procedure"
  | "constraint"
  | "exception"
  | "story"
  | "visual"
  | "exact"
  | "uncertainty";

export interface IngestNotebookObservation {
  kind: IngestObservationKind;
  statement: string;
  sourceRefs: string[];
  exactSnippet?: string;
}

export interface IngestNotebookRelation {
  from: string;
  to: string;
  relation: string;
  statement: string;
}

export interface IngestNotebookPass {
  id: string;
  contentHash: string;
  mode: "stratified" | "sequential";
  chunkNumbers: number[];
  totalChunks: number;
  coverageDone: boolean;
  createdAt: string;
  notedAt?: string;
  synthesis?: string;
  observations: IngestNotebookObservation[];
  relations: IngestNotebookRelation[];
  capabilityCandidates: string[];
  unresolved: string[];
  auditPassed?: boolean;
  /**
   * Set when finalize ACCEPTED this pass's unresolved points as the source's own
   * uncertainty rather than as an unfinished repair. The items remain in
   * `unresolved`; this records that a caller looked at them and chose to carry them,
   * so "accepted gap" and "resolved gap" can never be confused.
   */
  carriedUncertainty?: { items: string[]; acknowledgedAt: string };
}

export interface IngestNotebook {
  schemaVersion: 1;
  runId: string;
  sourceHash: string;
  sourceLabel: string;
  goal?: string;
  expectedChunks: number;
  passes: IngestNotebookPass[];
  /** Rolling, source-wide semantic scratchpad updated after every noted pass.
   * It is bounded model context; full pass observations remain losslessly on disk. */
  workingSynthesis?: string;
  synthesis?: string;
  capabilityFamilies: string[];
  finalizedAt?: string;
}

function safeRunId(runId: string): string {
  return String(runId || "run").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "run";
}

function currentFilePath(root: string, runId: string): string {
  return path.join(root, ".clasp", "runs", safeRunId(runId), "ingest-notebook.json");
}

function sourceFilePath(root: string, runId: string, sourceHash: string): string {
  const safeHash = String(sourceHash || "unknown")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 160) || "unknown";
  return path.join(
    root,
    ".clasp",
    "runs",
    safeRunId(runId),
    "ingest-notebooks",
    `${safeHash}.json`,
  );
}

function clean(value: unknown, max = 16_000): string {
  return String(value || "").replace(/\u0000/g, "").trim().slice(0, max);
}

function strings(value: unknown, maxItems = 80, maxChars = 500): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => clean(item, maxChars)).filter(Boolean))].slice(0, maxItems);
}

export function writeIngestNotebook(root: string, runId: string, notebook: IngestNotebook): void {
  const body = `${JSON.stringify(notebook, null, 2)}\n`;
  // Source-keyed files preserve every source studied during a compound ingest
  // run. The legacy/current pointer keeps existing callers and old sessions
  // readable without merging unrelated source scratchpads.
  for (const file of [
    sourceFilePath(root, runId, notebook.sourceHash),
    currentFilePath(root, runId),
  ]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, body, "utf8");
    fs.renameSync(tmp, file);
  }
}

export function readIngestNotebook(
  root: string,
  runId: string,
  sourceHash?: string,
): IngestNotebook | undefined {
  const candidates = sourceHash
    ? [sourceFilePath(root, runId, sourceHash), currentFilePath(root, runId)]
    : [currentFilePath(root, runId)];
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as IngestNotebook;
      if (
        parsed?.schemaVersion === 1 &&
        Array.isArray(parsed.passes) &&
        (!sourceHash || parsed.sourceHash === sourceHash)
      ) return parsed;
    } catch {
      // Try the legacy/current pointer when a source-keyed notebook is absent.
    }
  }
  return undefined;
}

export function pendingIngestPass(root: string, runId: string, sourceHash?: string): IngestNotebookPass | undefined {
  return readIngestNotebook(root, runId, sourceHash)?.passes.find((pass) => !pass.notedAt);
}

export function recordIngestPass(opts: {
  root: string;
  runId: string;
  sourceHash: string;
  sourceLabel: string;
  goal?: string;
  contentHash: string;
  content: string;
  mode?: string;
  totalChunks?: number;
  coverageDone?: boolean;
}): { notebook: IngestNotebook; pass: IngestNotebookPass } {
  const chunkNumbers = [...String(opts.content || "").matchAll(/###\s+CHUNK\s+(\d+)\s*\/\s*(\d+)/gi)]
    .map((match) => Number(match[1]))
    .filter((value) => Number.isInteger(value) && value > 0);
  const detectedTotal = [...String(opts.content || "").matchAll(/###\s+CHUNK\s+\d+\s*\/\s*(\d+)/gi)]
    .map((match) => Number(match[1]))
    .find((value) => Number.isInteger(value) && value > 0);
  const totalChunks = Math.max(0, Number(opts.totalChunks || detectedTotal || 0));
  if (totalChunks === 1 && !chunkNumbers.length && String(opts.content || "").trim()) chunkNumbers.push(1);
  // NOTE: a caller that reports coverage complete while declaring NO chunk total is
  // deliberately still refused by finalize (`expectedChunks: 0` is never used for
  // coverage — pinned by ingest-job-check, and the shape is genuinely ambiguous
  // between "one window" and "unknown extent"). The INGEST TOOL therefore declares
  // the count when it knows coverage is complete but cannot resolve a total; see the
  // recordIngestPass call in src/core/tools/ingest.ts.
  const mode = opts.mode === "sequential" ? "sequential" : "stratified";
  const id = `pass_${crypto.createHash("sha256").update(`${opts.sourceHash}:${opts.contentHash}:${mode}`).digest("hex").slice(0, 12)}`;
  let notebook = readIngestNotebook(opts.root, opts.runId, opts.sourceHash);
  if (!notebook) {
    notebook = {
      schemaVersion: 1,
      runId: opts.runId,
      sourceHash: opts.sourceHash,
      sourceLabel: opts.sourceLabel,
      ...(opts.goal ? { goal: opts.goal } : {}),
      expectedChunks: totalChunks,
      passes: [],
      capabilityFamilies: [],
    };
  }
  const prior = notebook.passes.find((pass) => pass.id === id);
  if (prior) return { notebook, pass: prior };
  const pass: IngestNotebookPass = {
    id,
    contentHash: opts.contentHash,
    mode,
    chunkNumbers: [...new Set(chunkNumbers)].sort((a, b) => a - b),
    totalChunks,
    coverageDone: !!opts.coverageDone,
    createdAt: new Date().toISOString(),
    observations: [],
    relations: [],
    capabilityCandidates: [],
    unresolved: [],
  };
  // New evidence reopens a previously finalized source. A stale final
  // synthesis cannot authorize capsules until the added pass is noted and the
  // complete source is finalized again.
  delete notebook.finalizedAt;
  delete notebook.synthesis;
  notebook.expectedChunks = Math.max(notebook.expectedChunks || 0, totalChunks);
  notebook.sourceLabel = opts.sourceLabel || notebook.sourceLabel;
  if (opts.goal) notebook.goal = opts.goal;
  notebook.passes.push(pass);
  writeIngestNotebook(opts.root, opts.runId, notebook);
  return { notebook, pass };
}

export function noteIngestPass(opts: {
  root: string;
  runId: string;
  sourceHash?: string;
  passId?: string;
  observations?: unknown;
  relations?: unknown;
  capabilityCandidates?: unknown;
  unresolved?: unknown;
  synthesis?: unknown;
  cumulativeSynthesis?: unknown;
  auditPassed?: boolean;
}): IngestNotebook {
  const notebook = readIngestNotebook(opts.root, opts.runId, opts.sourceHash);
  if (!notebook) throw new Error("no active ingest notebook; call ingest first");
  const pass = opts.passId
    ? notebook.passes.find((item) => item.id === opts.passId)
    : [...notebook.passes].reverse().find((item) => !item.notedAt);
  if (!pass) {
    /**
     * No pending pass. Two very different situations reach here, and telling them
     * apart is what stops a run from abandoning a finished ingest.
     *
     * MEASURED (run_mub3254l_yyluao and run_mub3cx4t_9vob19, both live): the
     * automatic researcher notes the pack AND finalizes the notebook in the same
     * call, so the model's very next `ingest_note` — the step the prose block told it
     * was optional — hits "latest pending not found". In both runs the model then
     * treated the pipeline as broken: it re-ran `ingest` and `capsule_ingest`, one run
     * started a topic-based web job that paused on URL discovery, and neither ever
     * called `memory_propose`. The ingest was in fact COMPLETE.
     */
    if (notebook.finalizedAt) {
      throw new Error(
        `ingest notebook is already FINALIZED for this source (${notebook.passes.length} noted pass(es), ` +
          `synthesis ${String(notebook.synthesis || "").length} chars) — there is no pending pass to note and nothing ` +
          "left to ingest. The next step is memory_propose with this source's sourceHandle and the notebook's grounded " +
          "observations; do not re-ingest the source and do not call capsule_ingest",
      );
    }
    throw new Error(`ingest notebook pass not found: ${opts.passId || "latest pending"}`);
  }
  const allowedKinds = new Set<IngestObservationKind>([
    "context", "concept", "procedure", "constraint", "exception", "story", "visual", "exact", "uncertainty",
  ]);
  pass.observations = Array.isArray(opts.observations)
    ? opts.observations.flatMap((value) => {
        if (!value || typeof value !== "object") return [];
        const item = value as Record<string, unknown>;
        const statement = clean(item.statement ?? item.finding, 64_000);
        if (!statement) return [];
        const rawKind = clean(item.kind, 40) as IngestObservationKind;
        const kind = allowedKinds.has(rawKind) ? rawKind : "context";
        // A quoted code/formula block must not be clipped into a different
        // exact atom. Source packs are already bounded before this boundary.
        const exactSnippet = clean(item.exactSnippet ?? item.snippet, 256_000);
        return [{
          kind,
          statement,
          sourceRefs: strings(item.sourceRefs ?? item.sources, 24, 240),
          ...(exactSnippet ? { exactSnippet } : {}),
        }];
      }).slice(0, 512)
    : [];
  pass.relations = Array.isArray(opts.relations)
    ? opts.relations.flatMap((value) => {
        if (!value || typeof value !== "object") return [];
        const item = value as Record<string, unknown>;
        const from = clean(item.from, 240);
        const to = clean(item.to, 240);
        const relation = clean(item.relation, 80);
        const statement = clean(item.statement, 1_000);
        return from && to && relation && statement ? [{ from, to, relation, statement }] : [];
      }).slice(0, 512)
    : [];
  pass.capabilityCandidates = strings(opts.capabilityCandidates, 512, 1_000);
  pass.unresolved = strings(opts.unresolved, 512, 4_000);
  if (opts.auditPassed !== undefined) pass.auditPassed = opts.auditPassed;
  if (!pass.observations.length) throw new Error("ingest_note needs at least one grounded observation from this pass");
  const synthesis = clean(opts.synthesis, 64_000);
  if (!synthesis) {
    throw new Error("ingest_note needs a passSynthesis connecting this pack's source-grounded meaning and relationships");
  }
  const previouslyNoted = notebook.passes.filter((item) => !!item.notedAt).length;
  const cumulative = clean(opts.cumulativeSynthesis, 192_000);
  if (previouslyNoted > 0 && !cumulative) {
    throw new Error(
      "ingest_note needs cumulativeSynthesis after the first pass: merge the prior DURABLE INGEST RESEARCH NOTEBOOK with this pass into one source-wide model, preserving procedures, constraints, exceptions, relations, exact anchors/source refs, and unresolved gaps",
    );
  }
  pass.synthesis = synthesis;
  pass.notedAt = new Date().toISOString();
  notebook.workingSynthesis = cumulative || synthesis;
  notebook.capabilityFamilies = [...new Set([
    ...notebook.capabilityFamilies,
    ...pass.capabilityCandidates,
  ])].slice(0, 512);
  writeIngestNotebook(opts.root, opts.runId, notebook);
  return notebook;
}

export function finalizeIngestNotebook(opts: {
  root: string;
  runId: string;
  sourceHash?: string;
  synthesis: unknown;
  capabilityFamilies?: unknown;
  /**
   * The caller affirms that the remaining `unresolved` entries are the SOURCE's own
   * uncertainty (what the source does not state), not an unfinished repair.
   *
   * MEASURED (run_mub25yc8_va2v3z, a 989-byte runbook ingested live): the pass held
   * 15 grounded observations and 4 relations, its audit was NOT marked failed, and it
   * carried five open questions — e.g. "what 'treat that as unknown rather than as a
   * mismatch' requires operationally at step 3 … is not specified". Those are exactly
   * the `uncertainty` facet mechanism 3 exists to preserve, and the old guard refused
   * every one of them, so a careful ingest that recorded what it did not know could
   * NEVER produce a capsule. Storing the source's uncertainty AS uncertainty is
   * strictly better than storing nothing.
   *
   * The acceptance is explicit and recorded (`IngestNotebookPass.carriedUncertainty`),
   * so an accepted gap can never be mistaken for a resolved one, and a pass the
   * auditor rejected (`auditPassed: false`) still refuses unconditionally.
   */
  acknowledgeUncertainty?: boolean;
}): IngestNotebook {
  const notebook = readIngestNotebook(opts.root, opts.runId, opts.sourceHash);
  if (!notebook) throw new Error("no active ingest notebook; call ingest first");
  const pending = notebook.passes.filter((pass) => !pass.notedAt);
  if (pending.length) throw new Error(`note every loaded pass before finalizing: ${pending.map((pass) => pass.id).join(", ")}`);
  const coveredChunks = new Set(notebook.passes
    .filter((pass) => !!pass.notedAt)
    .flatMap((pass) => pass.chunkNumbers));
  const coverageDone = notebook.passes.some((pass) => pass.coverageDone && !!pass.notedAt);
  // Unchanged strictness: a declared total must be met chunk by chunk and
  // `expectedChunks` may never be 0 — `ingest-job-check` pins exactly that
  // ("coverage inventory must never use expectedChunks:0"). The single-window case is
  // made REAL at the caller instead (src/core/tools/ingest.ts), so this guard stays
  // as strict as it was rather than being relaxed to work around it.
  if (!coverageDone || notebook.expectedChunks <= 0 || coveredChunks.size < notebook.expectedChunks) {
    throw new Error(
      `cannot finalize before complete source coverage: noted ${coveredChunks.size}/${notebook.expectedChunks || "?"} distinct chunks`,
    );
  }
  // A pass the AUDITOR rejected is a repair task, never uncertainty.
  if (notebook.passes.some((pass) => pass.auditPassed === false)) {
    throw new Error("cannot finalize while a source pass has an unresolved semantic audit; repair the recorded gap first");
  }
  const unresolvedPasses = notebook.passes.filter((pass) => pass.unresolved.length > 0);
  // THE PRODUCT RULE the live ingest forced (see `acknowledgeUncertainty` above).
  // The wording keeps the established refusal sentence (a checked contract refers to
  // it) and adds the ONE new affordance: a caller that has read the open points and
  // judged them to be the source's own uncertainty can carry them, explicitly.
  if (unresolvedPasses.length && opts.acknowledgeUncertainty !== true) {
    throw new Error(
      `cannot finalize while a source pass has an unresolved semantic audit; repair the recorded gap first. ` +
        `${unresolvedPasses.reduce((sum, pass) => sum + pass.unresolved.length, 0)} open point(s) across ${unresolvedPasses.length} pass(es) ` +
        "may instead be carried as this source's recorded uncertainty by re-calling with acknowledgeUncertainty",
    );
  }
  if (unresolvedPasses.length) {
    // The acceptance is recorded ON the pass; the items stay. An accepted gap is
    // preserved as uncertainty, never silently dropped.
    for (const pass of unresolvedPasses) {
      pass.carriedUncertainty = { items: [...pass.unresolved], acknowledgedAt: new Date().toISOString() };
    }
  }
  const synthesis = clean(opts.synthesis, 192_000);
  if (!synthesis) throw new Error("final synthesis is empty; preserve the complete source model and its source-grounded relationships");
  notebook.synthesis = synthesis;
  notebook.capabilityFamilies = [...new Set([
    ...notebook.capabilityFamilies,
    ...strings(opts.capabilityFamilies, 512, 1_000),
  ])].slice(0, 512);
  notebook.finalizedAt = new Date().toISOString();
  writeIngestNotebook(opts.root, opts.runId, notebook);
  return notebook;
}

export function notebookReceipt(notebook: IngestNotebook): Record<string, unknown> {
  const noted = notebook.passes.filter((pass) => !!pass.notedAt);
  const covered = new Set(noted.flatMap((pass) => pass.chunkNumbers));
  const sequential = new Set(noted.filter((pass) => pass.mode === "sequential").flatMap((pass) => pass.chunkNumbers));
  return {
    sourceHash: notebook.sourceHash,
    passes: notebook.passes.length,
    notedPasses: noted.length,
    coveredChunks: covered.size,
    sequentialChunks: sequential.size,
    expectedChunks: notebook.expectedChunks,
    observations: noted.reduce((sum, pass) => sum + pass.observations.length, 0),
    relations: noted.reduce((sum, pass) => sum + pass.relations.length, 0),
    capabilityFamilies: notebook.capabilityFamilies.length,
    workingSynthesisChars: notebook.workingSynthesis?.length || 0,
    finalized: !!notebook.finalizedAt,
  };
}

/** Compact semantic scratchpad inserted beside each new source pack. Raw source
 * remains reopenable in the source-map ledger; this view carries the reasoning
 * accumulated across prior packs without replaying page chrome or full history. */
export function renderIngestNotebookContext(notebook: IngestNotebook, maxChars = 80_000): string {
  const sections = notebook.passes
    .filter((pass) => !!pass.notedAt)
    .map((pass, index) => {
      const exact = pass.observations
        .filter((item) => item.kind === "exact")
        .slice(0, 24)
        .map((item) =>
          `- ${item.statement}` +
          (item.sourceRefs.length ? ` [${item.sourceRefs.join(", ")}]` : "") +
          (item.exactSnippet ? `\n  snippet: ${item.exactSnippet.slice(0, 800)}` : ""),
        );
      return [
        `### Noted pass ${index + 1} (${pass.mode}; chunks ${pass.chunkNumbers.join(",") || "unwindowed"})`,
        pass.synthesis || "",
        pass.relations.length
          ? `Relations:\n${pass.relations.map((item) => `- ${item.from} ${item.relation} ${item.to}: ${item.statement}`).join("\n")}`
          : "",
        exact.length ? `Exact anchors:\n${exact.join("\n")}` : "",
        pass.capabilityCandidates.length ? `Capabilities: ${pass.capabilityCandidates.join("; ")}` : "",
        pass.unresolved.length ? `Unresolved: ${pass.unresolved.join("; ")}` : "",
      ].filter(Boolean).join("\n");
    });
  const working = notebook.workingSynthesis
    ? `## CUMULATIVE SOURCE MODEL\n${notebook.workingSynthesis}`
    : "";
  const final = notebook.synthesis ? `## FINAL SOURCE SYNTHESIS\n${notebook.synthesis}` : "";
  const rendered = [
    "## DURABLE INGEST RESEARCH NOTEBOOK",
    working,
    ...sections,
    final,
  ].filter(Boolean).join("\n\n");
  if (rendered.length <= maxChars) return rendered;
  // The cumulative source model is the bounded semantic layer. Full pass
  // observations/relations/exact snippets remain in the source-keyed notebook
  // on disk; do not arbitrarily truncate through one of those records.
  return [
    "## DURABLE INGEST RESEARCH NOTEBOOK (bounded semantic layer)",
    working,
    "## COVERAGE INDEX",
    ...notebook.passes.filter((pass) => !!pass.notedAt).map((pass, index) =>
      `- pass ${index + 1}: ${pass.mode}; chunks ${pass.chunkNumbers.join(",") || "unwindowed"}; observations=${pass.observations.length}; relations=${pass.relations.length}; unresolved=${pass.unresolved.length}`,
    ),
    final,
  ].filter(Boolean).join("\n\n");
}

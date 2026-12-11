// The opt-in semantic segmentation path through the real `ingest` tool — mechanical checks.
//
// `segment.ts` (mechanical half) and `segment-judge.ts` (model-owned half) both have
// their own checks. What neither can prove on its own is the WIRING: that requesting
// `segmentation: "semantic"` actually changes the lane, that the structural default is
// untouched, that a failed judge never merges anything, and that what the brief claims
// is what the run produced.
//
// So every check below drives the registered `ingest` tool through a real `Registry`,
// against the real chunk lane, with a scripted provider standing in for the model:
//
//   * the default path (no `segmentation` argument) must produce the chunk lane's own
//     pack byte-for-byte, and must not call the provider at all;
//   * a judge that merges every pair must yield FEWER units than the structural cut and
//     say `judged: true`, quoting its own reason in the brief;
//   * a judge that splits every pair must yield exactly the structural units — the same
//     hashes an independent `segmentSource` run over the same sections produces;
//   * a judge that throws must keep the structural units, report `judged: false` and name
//     the failure;
//   * a requested-but-unavailable provider must be named, fall back to structural, and
//     leave the per-chunk receipt in place;
//   * the durable `chunk` phase must hold one entry per UNIT (its own `inputHash`, chars,
//     heading path and a reopenable start address), and a repeated semantic pass must
//     recognise those units by hash;
//   * uncovered ranges must be named whenever coverage is not exact.
//
// prototype/segmentation-optin-revert.cjs mutates the compiled ingest so the `semantic`
// request is ignored (a silent structural fallback) and requires these checks to go RED.

import { createHash } from "crypto";

import type { ChatOpts, ChatMessage, ChatResult, Provider, ToolSpec } from "../core/providers/types";
import type { ToolContext } from "../core/tools/registry";
import type { CapsuleSegmentationReport } from "../core/tools/ingest";

/** Same signature as smoke.ts / smoke4.ts check(); declared locally on purpose — this
 *  module must not import the smoke harness that runs it. */
type CheckFn = (name: string, ok?: boolean, detail?: string) => void;

/** Chars of PDF/book body per pass. The floor the tool itself enforces is 24 000, so the
 *  fixture below must be longer than that to enter the chunked lane at all. */
const PASS_CHARS = 24_000;
const RUN_ID = "run_segmentation_optin";
/** `buildBrief` windows the pack at this size; the default-path check reproduces it. */
const WINDOW_CHARS = 20_000;

const FILLER =
  "The retained section text is deterministic so that every unit hash depends only on these " +
  "characters, and a rewrite in another section cannot change it. ";

/** One structural section: a markdown heading line (which the chunker's ranges EXCLUDE)
 *  plus a body long enough to own a chunk of its own at maxChars=2800. */
function fixtureSection(index: number, token: string): string {
  const body = Array.from(
    { length: 9 },
    (_, line) => `${FILLER}Line ${line + 1} of section ${index} carries the marker ${token}.`,
  ).join("\n\n");
  return `## Unit ${index} — ${token}\n\n${body}`;
}

const TOKENS = Array.from({ length: 14 }, (_, index) => `alpha-k${index + 1}x`);
const SOURCE_TEXT = TOKENS.map((token, index) => fixtureSection(index + 1, token)).join("\n\n");
const HEADINGS = TOKENS.map((token, index) => `## Unit ${index + 1} — ${token}`);

interface StubCall {
  messages: ChatMessage[];
  tools: ToolSpec[];
  opts?: ChatOpts;
}

interface StubProvider extends Provider {
  readonly calls: StubCall[];
}

/** A provider that answers from a script and records every call. `model` is exposed the
 *  way an adapter would expose one, so the judge label can name it. */
function stubProvider(config: {
  name?: string;
  model?: string;
  answer: (call: number) => { text: string } | { throws: string };
}): StubProvider {
  const calls: StubCall[] = [];
  const provider = {
    name: config.name || "mock",
    model: config.model,
    capabilities: () => ({
      streaming: false,
      nativeTools: true,
      vision: false,
      contextWindow: 128_000,
      maxOutputTokens: 32_000,
      reasoning: "none" as const,
      samplingWhileThinking: true,
    }),
    estimateTokens: (text: string): number => Math.ceil(String(text || "").length / 4),
    chat: async (messages: ChatMessage[], tools: ToolSpec[], opts?: ChatOpts): Promise<ChatResult> => {
      calls.push({ messages, tools, opts });
      const answer = config.answer(calls.length - 1);
      if ("throws" in answer) throw new Error(answer.throws);
      return { text: answer.text, toolCalls: [], usage: { prompt: 0, completion: 0 } };
    },
    calls,
  };
  return provider as unknown as StubProvider;
}

/** `buildBrief`'s windowing, reproduced so the default-path comparison is byte-exact. */
function windowedBody(text: string): string {
  const windows: string[] = [];
  for (let at = 0; at < text.length; at += WINDOW_CHARS) windows.push(text.slice(at, at + WINDOW_CHARS));
  return windows.map((slice, index) => `<<< window ${index + 1}/${windows.length} >>>\n${slice}`).join("\n\n");
}

function chunkHeaders(body: string): string[] {
  return [...String(body || "").matchAll(/###\s+CHUNK\s+\d+\s*\/\s*\d+/gi)].map((match) => match[0]);
}

function segmentationOf(result: { data?: Record<string, unknown> }): CapsuleSegmentationReport | undefined {
  const value = result.data?.segmentation;
  return value && typeof value === "object" ? (value as CapsuleSegmentationReport) : undefined;
}

/** The left/right pair a judge call asked about, parsed from the call's user packet. */
function judgePair(call: StubCall): { left: string; right: string; leftHeading: string[]; rightHeading: string[] } | null {
  const user = call.messages.find((message) => message.role === "user");
  if (!user) return null;
  try {
    const parsed = JSON.parse(user.content) as {
      left?: { text?: unknown; headingPath?: unknown };
      right?: { text?: unknown; headingPath?: unknown };
    };
    const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
    return {
      left: String(parsed.left?.text ?? ""),
      right: String(parsed.right?.text ?? ""),
      leftHeading: strings(parsed.left?.headingPath),
      rightHeading: strings(parsed.right?.headingPath),
    };
  } catch {
    return null;
  }
}

export async function runSegmentationOptInCheck(checkFn: CheckFn): Promise<void> {
  const fs = await import("fs");
  const os = await import("os");
  const path = await import("path");
  const { Registry } = await import("../core/tools/registry");
  const { registerIngestTool } = await import("../core/tools/ingest");
  const { CheckpointStore } = await import("../core/tools/checkpoints");
  const { prepareTextIngest } = await import("../core/media/text-ingest");
  const { hybridStructureChunks } = await import("../core/media/chunk");
  const { readChunkPhaseReceipt } = await import("../core/memory/ingest-phase-receipt");
  const { corpusSliceAddress } = await import("../core/media/corpus-address");
  const { createProviderBoundaryJudge } = await import("../core/memory/segment-judge");
  const { segmentSource } = await import("../core/memory/segment");

  const base = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-segmentation-optin-"));
  const sourceId = `src_${createHash("sha256").update(SOURCE_TEXT, "utf8").digest("hex").slice(0, 16)}`;
  let scenarios = 0;
  const newRoot = (name: string): string => {
    scenarios += 1;
    const dir = path.join(base, `${String(scenarios).padStart(2, "0")}-${name}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  const ctxFor = (root: string): ToolContext => ({
    root,
    runId: RUN_ID,
    approval: async () => "deny",
    checkpoints: new CheckpointStore(root),
  });
  /** Drive the registered tool exactly as the loop does. */
  const ingest = async (
    root: string,
    provider: Provider | null,
    args?: Record<string, unknown>,
  ): Promise<{ ok?: boolean; output?: string; error?: string; data?: Record<string, unknown> }> => {
    const registry = new Registry();
    registerIngestTool(registry, {
      getProvider: () => provider,
      getTokenBudgets: () => ({ ingestPassChars: PASS_CHARS }),
    });
    return registry.dispatch(
      "ingest",
      { source: SOURCE_TEXT, sourceType: "text", ...(args || {}) },
      ctxFor(root),
    ) as Promise<{ ok?: boolean; output?: string; error?: string; data?: Record<string, unknown> }>;
  };
  // A `scenario(name, body)` wrapper (and its `errorText` helper) used to sit here. Nothing
  // ever called it: every scenario below runs inline inside the single try/finally, and a
  // throw is already reported as a failure — the phase-4 runner turns it into a red
  // "phase-4 semantic segmentation opt-in completed without throwing" check and
  // prototype/run-single-group.cjs exits non-zero on a crash. Dead wrappers only contribute
  // assertion sites that can never run (the quality census counted it as a dormant group), so
  // it was deleted rather than left as fake coverage.
  const MERGE_REASON = "both halves state the same activation contract";
  const SPLIT_REASON = "each half activates a different capability";

  try {
    // ------------------------------------------------------------------
    // The structural default: byte-identical pack, per-chunk receipt, no model call.
    // ------------------------------------------------------------------
    const defaultRoot = newRoot("default");
    const structuralStub = stubProvider({ model: "stub-model", answer: () => ({ text: "" }) });
    const defaultResult = await ingest(defaultRoot, structuralStub);
    // The lane's own producer, run on a pristine root so no coverage/carry state from the
    // ingest call above can influence it.
    const laneRoot = newRoot("lane");
    // Same label the text lane passes, so the pack header line is comparable too.
    const lane = prepareTextIngest(SOURCE_TEXT, `literal text (${SOURCE_TEXT.length} chars)`, {
      projectRoot: laneRoot,
      budgetChars: PASS_CHARS,
      chunkFrom: 0,
    });
    const defaultHeaders = chunkHeaders(String(defaultResult.output || ""));
    checkFn(
      "the default ingest path is byte-identical to the chunk lane (same corpusHash, chunks and pack)",
      defaultResult.ok === true
        && defaultResult.data?.corpusHash === lane.corpusHash
        && defaultResult.data?.chunks === lane.chunkCount
        && defaultHeaders.length >= 8
        && defaultHeaders.join("|") === chunkHeaders(lane.briefBody).join("|")
        && String(defaultResult.output || "").includes(windowedBody(lane.briefBody)),
      `ok=${String(defaultResult.ok)} corpusHash=${String(defaultResult.data?.corpusHash).slice(0, 12)}/${lane.corpusHash.slice(0, 12)} ` +
        `chunks=${String(defaultResult.data?.chunks)}/${lane.chunkCount} headers=${defaultHeaders.length} ` +
        `packVerbatim=${String(defaultResult.output || "").includes(windowedBody(lane.briefBody))} ` +
        (defaultResult.ok ? "" : `error=${String(defaultResult.error || "")}`),
    );
    checkFn(
      "no model call happens on the structural path",
      structuralStub.calls.length === 0 && defaultResult.ok === true,
      `${structuralStub.calls.length} provider call(s)`,
    );
    const defaultReceipt = readChunkPhaseReceipt(defaultRoot, RUN_ID, sourceId);
    const defaultChunkReceipt = defaultResult.data?.chunkReceipt as
      | { recorded?: number; receiptEntries?: number; processed?: number }
      | undefined;
    checkFn(
      "the structural path still records one receipt entry per chunk",
      defaultReceipt.state === "usable"
        && defaultReceipt.entries.length === defaultHeaders.length
        && defaultChunkReceipt?.recorded === defaultHeaders.length
        && defaultResult.data?.segmentation === undefined,
      `state=${defaultReceipt.state} entries=${defaultReceipt.entries.length} headers=${defaultHeaders.length} ` +
        `recorded=${String(defaultChunkReceipt?.recorded)} dataKeys=${Object.keys(defaultResult.data || {}).includes("segmentation")}`,
    );

    // ------------------------------------------------------------------
    // A judge that merges everything: fewer units, judged: true, reason quoted.
    // ------------------------------------------------------------------
    const mergeRoot = newRoot("merge");
    const mergeStub = stubProvider({
      model: "stub-model",
      answer: () => ({ text: JSON.stringify({ merge: true, reason: MERGE_REASON }) }),
    });
    const mergeResult = await ingest(mergeRoot, mergeStub, { segmentation: "semantic" });
    const mergeReport = segmentationOf(mergeResult);
    const mergeReceipt = readChunkPhaseReceipt(mergeRoot, RUN_ID, sourceId);
    checkFn(
      "a semantic request with a merge-everything judge yields fewer units, judged: true, and quotes its reason",
      mergeResult.ok === true
        && mergeReport?.mode === "semantic"
        && mergeReport?.judge === "mock/stub-model"
        && typeof mergeReport?.units === "number"
        && mergeReport.units > 0
        && mergeReport.units < lane.chunkCount
        && mergeReport.judged === true
        && mergeReport.boundariesTotal === lane.chunkCount - 1
        && mergeReport.boundariesJudged === mergeReport.boundariesTotal
        && new RegExp(`^segmentation: semantic \\(judge: mock/stub-model, ${mergeReport.units} units, ${mergeReport.boundariesTotal} boundaries judged\\)$`, "m")
          .test(String(mergeResult.output || ""))
        && String(mergeResult.output || "").includes("judged: true")
        && String(mergeResult.output || "").includes(`judge merge: ${MERGE_REASON}`),
      `ok=${String(mergeResult.ok)} mode=${String(mergeReport?.mode)} judge=${String(mergeReport?.judge)} ` +
        `units=${String(mergeReport?.units)}/${lane.chunkCount} judged=${String(mergeReport?.judged)} ` +
        `boundaries=${String(mergeReport?.boundariesJudged)}/${String(mergeReport?.boundariesTotal)} calls=${mergeStub.calls.length}` +
        ` reasonQuoted=${String(mergeResult.output || "").includes(`judge merge: ${MERGE_REASON}`)}` +
        (mergeResult.ok ? "" : ` error=${String(mergeResult.error || "")}`),
    );
    checkFn(
      "the brief condenses repeated boundary clauses while the unit record keeps them verbatim",
      (mergeReport?.unitIndex?.[0]?.boundaryReason.match(/judge merge:/g) || []).length === 3
        && String(mergeResult.output || "").includes("[+2 repeated clause(s) omitted]")
        && String(mergeResult.output || "").includes(`  why: document start: no left boundary to judge; judge merge: ${MERGE_REASON}`),
      `recordedMentions=${String((mergeReport?.unitIndex?.[0]?.boundaryReason.match(/judge merge:/g) || []).length)} ` +
        `condensed=${String(String(mergeResult.output || "").includes("[+2 repeated clause(s) omitted]"))}`,
    );
    checkFn(
      "the receipt follows the units, not the chunks, on the semantic path",
      mergeReport?.mode === "semantic"
        && mergeReceipt.state === "usable"
        && typeof mergeReport.units === "number"
        && mergeReceipt.entries.length === mergeReport.units
        && mergeReceipt.entries.length < lane.chunkCount
        && mergeReport.receipt?.recorded === mergeReport.units
        && mergeReport.receipt?.processed === mergeReport.units
        && mergeReport.receipt?.skipped === 0,
      `entries=${mergeReceipt.entries.length} units=${String(mergeReport?.units)} chunks=${lane.chunkCount} ` +
        `receipt=${String(mergeReport?.receipt?.summary || "")}`,
    );

    // ------------------------------------------------------------------
    // A judge that splits everything: exactly the structural units.
    // ------------------------------------------------------------------
    const splitRoot = newRoot("split");
    const splitStub = stubProvider({
      model: "stub-model",
      answer: () => ({ text: JSON.stringify({ merge: false, reason: SPLIT_REASON }) }),
    });
    const splitResult = await ingest(splitRoot, splitStub, { segmentation: "semantic" });
    const splitReport = segmentationOf(splitResult);
    checkFn(
      "a semantic request with a split-everything judge keeps the structural units",
      splitResult.ok === true
        && splitReport?.mode === "semantic"
        && splitReport?.units === lane.chunkCount
        && splitReport?.judged === true
        && splitReport?.coverageExact === false
        && String(splitResult.output || "").includes(`judge split: ${SPLIT_REASON}`),
      `units=${String(splitReport?.units)}/${lane.chunkCount} judged=${String(splitReport?.judged)} ` +
        `coverageExact=${String(splitReport?.coverageExact)}`,
    );
    // An independent run of the segmenter over the same sections with the same scripted
    // answers: the wiring's units must be the segmenter's units, hash for hash.
    const sections = hybridStructureChunks(SOURCE_TEXT, { maxChars: 2_800, mergePeers: true });
    const directStub = stubProvider({
      model: "stub-model",
      answer: () => ({ text: JSON.stringify({ merge: false, reason: SPLIT_REASON }) }),
    });
    const direct = await segmentSource(SOURCE_TEXT, sections, {
      judge: createProviderBoundaryJudge(directStub),
    });
    const wiredHashes = (splitReport?.unitIndex || []).map((unit) => unit.inputHash);
    checkFn(
      "the wired units are the segmenter's units (same hashes, no re-derivation)",
      wiredHashes.length === direct.units.length
        && wiredHashes.every((hash, index) => hash === direct.units[index].inputHash)
        && (splitReport?.unitIndex || []).every((unit, index) => unit.start === direct.units[index].start
          && unit.end === direct.units[index].end
          && unit.boundaryReason === direct.units[index].boundaryReason),
      `wired=${wiredHashes.length} direct=${direct.units.length} equal=${String(
        wiredHashes.every((hash, index) => hash === direct.units[index]?.inputHash),
      )}`,
    );
    checkFn(
      "one bounded no-tools judge call per adjacent pair, in document order",
      splitStub.calls.length === sections.length - 1
        && splitStub.calls.every((call) => call.tools.length === 0)
        && splitStub.calls.every((call) => (call.opts?.maxTokens || 0) <= 400)
        && splitStub.calls.every((call) => call.opts?.timeoutMs === 45_000)
        && splitStub.calls.every((call) => call.opts?.reasoning?.level === "off")
        && splitStub.calls.every((call, index) => {
          const pair = judgePair(call);
          return !!pair && pair.left === sections[index].text && pair.right === sections[index + 1].text;
        }),
      `calls=${splitStub.calls.length} pairs=${sections.length - 1} ` +
        `timeouts=${[...new Set(splitStub.calls.map((call) => String(call.opts?.timeoutMs)))].join(",")} ` +
        `leftsMatch=${String(splitStub.calls.every((call, index) => judgePair(call)?.left === sections[index]?.text))}`,
    );
    checkFn(
      "uncovered ranges are named when coverageExact is false",
      splitReport?.coverageExact === false
        && splitReport?.gapCount === HEADINGS.length
        && (splitReport?.gaps || []).length === HEADINGS.length
        && (splitReport?.gaps || []).every((gap, index) => gap.excerpt === HEADINGS[index])
        && (splitReport?.gaps || []).every((gap) => gap.end > gap.start)
        && String(splitResult.output || "").includes("segmentation coverage: NOT exact")
        && String(splitResult.output || "").includes(JSON.stringify(HEADINGS[0])),
      `coverageExact=${String(splitReport?.coverageExact)} gaps=${String(splitReport?.gapCount)} ` +
        `headings=${HEADINGS.length} first=${JSON.stringify(splitReport?.gaps?.[0]?.excerpt || "")}`,
    );

    // ------------------------------------------------------------------
    // A judge that throws: structural units, judged: false, failure reported.
    // ------------------------------------------------------------------
    const throwRoot = newRoot("throw");
    const throwStub = stubProvider({
      model: "stub-model",
      answer: () => ({ throws: "stub judge transport down" }),
    });
    const throwResult = await ingest(throwRoot, throwStub, { segmentation: "semantic" });
    const throwReport = segmentationOf(throwResult);
    checkFn(
      "a judge that throws keeps structural units, reports judged: false, and names the failure",
      throwResult.ok === true
        && throwReport?.mode === "semantic"
        && throwReport?.units === lane.chunkCount
        && throwReport?.judged === false
        && throwReport?.boundariesJudged === 0
        && throwReport?.boundariesTotal === lane.chunkCount - 1
        && (throwReport?.failures || []).some((failure) => failure.includes("stub judge transport down"))
        && String(throwResult.output || "").includes("judged: false")
        && String(throwResult.output || "").includes("stub judge transport down")
        && String(throwResult.output || "").includes("structural boundary kept"),
      `units=${String(throwReport?.units)}/${lane.chunkCount} judged=${String(throwReport?.judged)} ` +
        `failures=${String(throwReport?.failures?.length)} calls=${throwStub.calls.length}`,
    );

    // ------------------------------------------------------------------
    // A requested-but-unavailable provider: named, explicit, and structural.
    // ------------------------------------------------------------------
    const noProviderRoot = newRoot("no-provider");
    const noProviderResult = await ingest(noProviderRoot, null, { segmentation: "semantic" });
    const noProviderReport = segmentationOf(noProviderResult);
    const noProviderReceipt = readChunkPhaseReceipt(noProviderRoot, RUN_ID, sourceId);
    const noProviderHeaders = chunkHeaders(String(noProviderResult.output || ""));
    checkFn(
      "a semantic request without a provider is reported and falls back to structural by name",
      noProviderResult.ok === true
        && noProviderReport?.mode === "structural"
        && noProviderReport?.requested === "semantic"
        && noProviderReport?.units === null
        && noProviderReport?.judged === false
        && !noProviderReport?.judge
        && /no provider was available for the boundary judge/.test(noProviderReport?.fallback || "")
        && String(noProviderResult.output || "").includes("segmentation: structural")
        && String(noProviderResult.output || "").includes("semantic segmentation was requested")
        && String(noProviderResult.output || "").includes("judged: false")
        && noProviderHeaders.join("|") === defaultHeaders.join("|")
        && noProviderReceipt.state === "usable"
        && noProviderReceipt.entries.length === noProviderHeaders.length,
      `mode=${String(noProviderReport?.mode)} units=${String(noProviderReport?.units)} ` +
        `fallback=${String(noProviderReport?.fallback || "").slice(0, 80)} ` +
        `chunkReceiptEntries=${noProviderReceipt.entries.length}`,
    );

    // ------------------------------------------------------------------
    // The receipt: one entry per unit, carrying the unit's own identity.
    // ------------------------------------------------------------------
    const splitReceipt = readChunkPhaseReceipt(splitRoot, RUN_ID, sourceId);
    const units = splitReport?.unitIndex || [];
    const mismatches: string[] = [];
    for (const unit of units) {
      const entry = splitReceipt.entries.find((item) => item.chunk === unit.firstChunk);
      if (!entry) {
        mismatches.push(`unit${unit.index + 1}:no-entry`);
        continue;
      }
      if (entry.inputHash !== unit.inputHash) mismatches.push(`unit${unit.index + 1}:hash`);
      if (entry.chars.start !== unit.start || entry.chars.end !== unit.end) mismatches.push(`unit${unit.index + 1}:chars`);
      if ((entry.headingPath || []).join(" › ") !== unit.headingPath.join(" › ")) mismatches.push(`unit${unit.index + 1}:heading`);
      if (entry.address !== corpusSliceAddress(String(splitReport?.corpusHash || ""), unit.firstChunk)) {
        mismatches.push(`unit${unit.index + 1}:address`);
      }
      if (entry.chunk !== unit.sectionIndexes[0] + 1) mismatches.push(`unit${unit.index + 1}:start-chunk`);
    }
    checkFn(
      "the chunk receipt records one entry per unit, each with the unit's own inputHash",
      splitReceipt.state === "usable"
        && units.length === lane.chunkCount
        && splitReceipt.entries.length === units.length
        && mismatches.length === 0
        && splitReport?.receipt?.recorded === units.length,
      mismatches.slice(0, 6).join(", ")
        || `entries=${splitReceipt.entries.length} units=${units.length} state=${splitReceipt.state} ` +
          `hashes=sha256(unit text) addresses=ingest://<corpusHash>#chunk=<unit start chunk>`,
    );

    // ------------------------------------------------------------------
    // A repeated semantic pass recognises its own units by hash.
    // ------------------------------------------------------------------
    const repeatStub = stubProvider({
      model: "stub-model",
      answer: () => ({ text: JSON.stringify({ merge: false, reason: SPLIT_REASON }) }),
    });
    const repeatResult = await ingest(splitRoot, repeatStub, { segmentation: "semantic" });
    const repeatReport = segmentationOf(repeatResult);
    checkFn(
      "a repeated semantic pass skips the units it already recorded",
      repeatResult.ok === true
        && repeatReport?.receipt?.priorReceipt === "usable"
        && repeatReport?.receipt?.skipped === units.length
        && repeatReport?.receipt?.processed === 0
        && /already processed/.test(String(repeatResult.output || "")),
      `ok=${String(repeatResult.ok)} prior=${String(repeatReport?.receipt?.priorReceipt)} ` +
        `skipped=${String(repeatReport?.receipt?.skipped)} processed=${String(repeatReport?.receipt?.processed)}` +
        (repeatResult.ok ? "" : ` error=${String(repeatResult.error || "")}`),
    );

    // ------------------------------------------------------------------
    // An explicit structural request: the default behaviour, stated and judged: false.
    // ------------------------------------------------------------------
    const explicitRoot = newRoot("explicit-structural");
    const explicitStub = stubProvider({ model: "stub-model", answer: () => ({ text: "" }) });
    const explicitResult = await ingest(explicitRoot, explicitStub, { segmentation: "structural" });
    const explicitReport = segmentationOf(explicitResult);
    const explicitReceipt = readChunkPhaseReceipt(explicitRoot, RUN_ID, sourceId);
    const explicitHeaders = chunkHeaders(String(explicitResult.output || ""));
    checkFn(
      "an explicit structural request stays on the default path and says judged: false",
      explicitResult.ok === true
        && explicitReport?.requested === "structural"
        && explicitReport?.mode === "structural"
        && explicitReport?.units === null
        && explicitReport?.judged === false
        && explicitReport?.coverageExact === null
        && explicitStub.calls.length === 0
        && explicitHeaders.join("|") === defaultHeaders.join("|")
        && explicitReceipt.state === "usable"
        && explicitReceipt.entries.length === explicitHeaders.length
        && /^segmentation: structural$/m.test(String(explicitResult.output || ""))
        && String(explicitResult.output || "").includes("judged: false"),
      `requested=${String(explicitReport?.requested)} mode=${String(explicitReport?.mode)} ` +
        `units=${String(explicitReport?.units)} coverage=${String(explicitReport?.coverageExact)} ` +
        `calls=${explicitStub.calls.length} chunkReceiptEntries=${explicitReceipt.entries.length}`,
    );

    // ------------------------------------------------------------------
    // The "no model configured" placeholder is refused, not asked.
    // ------------------------------------------------------------------
    const unconfiguredRoot = newRoot("unconfigured");
    const unconfiguredStub = stubProvider({ model: "stub-model", answer: () => ({ text: "" }) });
    const unconfiguredProvider: Provider = { ...unconfiguredStub, name: "unconfigured" };
    const unconfiguredResult = await ingest(unconfiguredRoot, unconfiguredProvider, { segmentation: "semantic" });
    const unconfiguredReport = segmentationOf(unconfiguredResult);
    checkFn(
      "an unconfigured provider placeholder is refused by name, and never asked",
      unconfiguredResult.ok === true
        && unconfiguredReport?.mode === "structural"
        && unconfiguredReport?.judged === false
        && unconfiguredReport?.units === null
        && /no provider was available for the boundary judge/.test(unconfiguredReport?.fallback || "")
        && String(unconfiguredResult.output || "").includes("judged: false")
        && unconfiguredStub.calls.length === 0,
      `mode=${String(unconfiguredReport?.mode)} calls=${unconfiguredStub.calls.length} ` +
        `fallback=${String(unconfiguredReport?.fallback || "").slice(0, 80)}`,
    );

    // ------------------------------------------------------------------
    // Answers that are not the declared shape are refused, never guessed.
    // ------------------------------------------------------------------
    const proseRoot = newRoot("non-json");
    const proseStub = stubProvider({
      model: "stub-model",
      answer: () => ({ text: "Sure — these two clearly belong together, merge them." }),
    });
    const proseResult = await ingest(proseRoot, proseStub, { segmentation: "semantic" });
    const proseReport = segmentationOf(proseResult);
    checkFn(
      "a non-JSON judge reply is refused: structural units, judged: false, failure named",
      proseResult.ok === true
        && proseReport?.mode === "semantic"
        && proseReport?.units === lane.chunkCount
        && proseReport?.judged === false
        && proseReport?.boundariesJudged === 0
        && (proseReport?.failures || []).some((failure) => failure.includes("no JSON object"))
        && String(proseResult.output || "").includes("judged: false")
        && String(proseResult.output || "").includes("structural boundary kept"),
      `units=${String(proseReport?.units)}/${lane.chunkCount} judged=${String(proseReport?.judged)} ` +
        `failure=${String(proseReport?.failures?.[0] || "").slice(0, 90)}`,
    );

    const shapeRoot = newRoot("bad-shape");
    const shapeStub = stubProvider({
      model: "stub-model",
      answer: () => ({ text: JSON.stringify({ merge: "yes", reason: "" }) }),
    });
    const shapeResult = await ingest(shapeRoot, shapeStub, { segmentation: "semantic" });
    const shapeReport = segmentationOf(shapeResult);
    checkFn(
      "a JSON answer with the wrong shape is refused, not read as a merge",
      shapeResult.ok === true
        && shapeReport?.mode === "semantic"
        && shapeReport?.units === lane.chunkCount
        && shapeReport?.judged === false
        && (shapeReport?.failures || []).some((failure) => failure.includes("did not match {merge: boolean, reason: string}"))
        && !String(shapeResult.output || "").includes("judge merge:"),
      `units=${String(shapeReport?.units)}/${lane.chunkCount} judged=${String(shapeReport?.judged)} ` +
        `failure=${String(shapeReport?.failures?.[0] || "").slice(0, 90)}`,
    );

    // ------------------------------------------------------------------
    // Requesting semantic must not change how much source this pass reads.
    // ------------------------------------------------------------------
    checkFn(
      "the semantic request does not change the chunk pack, cursor or coverage",
      chunkHeaders(String(splitResult.output || "")).join("|") === defaultHeaders.join("|")
        && splitResult.data?.corpusHash === defaultResult.data?.corpusHash
        && splitResult.data?.chunks === defaultResult.data?.chunks
        && splitResult.data?.nextIndex === defaultResult.data?.nextIndex
        && splitResult.data?.coverageIncomplete === defaultResult.data?.coverageIncomplete,
      `headersEqual=${String(chunkHeaders(String(splitResult.output || "")).join("|") === defaultHeaders.join("|"))} ` +
        `chunks=${String(splitResult.data?.chunks)}/${String(defaultResult.data?.chunks)} ` +
        `nextIndex=${String(splitResult.data?.nextIndex)}/${String(defaultResult.data?.nextIndex)}`,
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

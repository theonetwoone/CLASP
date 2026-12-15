// D1 — MAKE CRAFT JUDGMENT CALLABLE *WHILE WORKING*, NOT ONLY AT THE END.
//
// WHY THIS EXISTS
//
// MEASURED (`run_example_748eca`, ledger seq 757 of 766): the craft verdict fired ONCE, after 62
// iterations and 8.04M tokens — after the budget was spent. On a cancelled run the only possible
// output was "Nothing was delivered." The judgment exists and is correct; it simply cannot
// influence anything, because at the terminus there is nothing left to influence.
//
// This tool is that same judgment, asked as a question the model can ask at any turn, and answered
// as ADVICE. It adds no gate, no stage, and no refusal: every field it returns is a statement about
// the artifact. Nothing in this file can block or approve anything, and nothing anywhere reads its
// result in a refusal branch (asserted by source contract in `checks-judge-artifact.ts`).
//
// ADDITIVE BY CONSTRUCTION — the craft layer is IMPORTED, never re-wired:
//
//   craft-judge.ts      judgeCraft            the semantic reviewer (owns taste when it answers)
//   craft-judge.ts      craftJudgeHeuristic  the mechanical fallback (composition + clone-fit scorers)
//   craft-judge.ts      applyCraftTasteGate  the EXISTING refusal path, read here — never called as a gate
//   delivery-gate.ts    assessHardCraftRejects, genericShowcaseScore,
//                       fakeInstrumentTheaterScore, baselineTokenCloneScore
//
// `judgeVisualDelta` is deliberately NOT called by this file: it lives at `craft-judge.ts:268` as a
// module-private function (the directive's `:133` reference is stale), and its only exported use is
// `judgeCraft`'s own before/after pass, which activates the moment this tool supplies BOTH a pre-edit
// and a current render ref in the `DeliveryEvidence` it hands over. Re-implementing it here would
// duplicate the paired-pixel audit; handing it the pixels lets the live one run. See
// `visualDelta` in the returned data — `null` means the guard did not hold (usually no before shot).
//
// D2 — THE PIXELS ARE ALREADY THERE. `render-evidence-refs.ts` resolves `.clasp/shots/<runId>/`,
// `.clasp/runs/<runId>/verify-vision/`, and stored `render` evidence bodies, and this tool hands the
// resulting paths both to `judgeCraft` (through `verifyUiShotPaths`/`uiBeforeShotPaths`, the fields
// its vision block reads) and to its own vision message. A run with screenshots present can no longer
// come back with "no render evidence supplied".

import * as fs from "fs";
import * as path from "path";

import type { Provider } from "../providers/types";
import { agentCallTimeoutMs, agentCompletionMaxTokens } from "../providers/reasoning";
import { loadVisionAttachments, VISION_COVERAGE_LIMIT, visionShotLabelLines } from "../media/vision-feed";
import { visionBudget } from "../media/image-resize";
import type { Registry, ToolContext, ToolDefinition, ToolResult } from "../tools/registry";
import type { DeliveryEvidence } from "../agent/delivery-gate";
import {
  assessHardCraftRejects,
  baselineTokenCloneScore,
  fakeInstrumentTheaterScore,
  genericShowcaseScore,
} from "../agent/delivery-gate";
import {
  applyCraftTasteGate,
  CRAFT_SYSTEM,
  craftJudgeHeuristic,
  judgeCraft,
  type CraftJudgeResult,
} from "../agent/craft-judge";
import {
  describeRenderEvidence,
  primaryRenderEvidencePaths,
  reportsRenderBlindness,
  resolveRenderEvidenceRefs,
  type RenderEvidenceRefs,
} from "../agent/render-evidence-refs";

/**
 * THE EXACT WORDS (directive §D1, lines 54-65) — used verbatim as the tool description and as the
 * semantics purpose, so the served text is this text and nothing paraphrases it.
 */
export const JUDGE_ARTIFACT_DESCRIPTION = [
  "Ask the craft question about an artifact you have already produced, and get a specific,",
  "unflattering answer back. Use this while working, not only before finish.",
  "",
  "Give it the artifact (a rendered path or URL, or the files you changed) and it returns:",
  "what a generic template would have produced instead, the concrete decisions only this work",
  "made, and a list of \"tells\" — the places where the work is unproven, generic, or asserted",
  "rather than shown. It also tells you which of its own claims it could NOT check, and why.",
  "",
  "This is advice, not a verdict. Nothing here can block or approve your work. Use it to decide",
  "what to fix next; call it again after you change something.",
].join("\n");

/**
 * THE EXACT WORDS (directive §D1, lines 71-73) — the question, verbatim, as `craft.distinctiveness`
 * already formulates it. It is asked as the first line of the judge packet and echoed in the result.
 */
export const CRAFT_DISTINCTIVENESS_QUESTION =
  "What would be lost if this delivery were replaced by a generic template? Name the specific " +
  "decisions, constraints or observations that only this work has; if there are none, say so plainly.";

/**
 * THE EXACT WORDS (directive §D2, lines 110-114) — what the judge may and may not conclude from the
 * evidence it was given. Part of the tool's own system text: a visual criterion judged from source
 * alone is reported unproven rather than assumed.
 */
export const EVIDENCE_COVERAGE_RULE =
  "Judge only what the evidence covers. State explicitly which criteria you could NOT check and " +
  "what evidence would be required. A visual criterion judged from source alone is unproven; " +
  "say so rather than assuming it.";

/** One criterion the judge could not check, and the evidence that would settle it. */
export interface UncheckedClaim {
  claim: string;
  why: string;
}

export interface JudgeArtifactVerdict {
  /** What a generic template would have produced instead. */
  genericInstead: string;
  /** The decisions, constraints or observations only this work has. Empty is a real answer. */
  specificDecisions: string[];
  /** Where the work is unproven, generic, or asserted rather than shown. */
  tells: string[];
  /** Criteria that could NOT be checked, each with the evidence that would be required. */
  uncheckedClaims: UncheckedClaim[];
  /** The question this verdict answers, verbatim. */
  question: string;
  /** Measured render evidence the judgment actually had. */
  renderEvidence: {
    refs: Array<{ path: string; label: string; viewport: string; source: string }>;
    /** True when at least one pixel could be attached to the judge. */
    supplied: boolean;
    /** True when the provider advertises vision, independent of successful delivery. */
    providerVision: boolean;
    /** Places a screenshot should have been and was not, with the reason. */
    gaps: Array<{ source: string; reason: string }>;
  };
  /** Which path produced the prose: the semantic reviewer, or the mechanical fallback. */
  judgedBy: "model" | "heuristic";
  /** Advice-only restatement of the EXISTING gate's answer. Nothing acts on it. */
  existingGateAdvice: { wouldRefuse: boolean; reason: string };
  /** Composition/clone-fit scorer output, shown so a "tell" can be traced to its source. */
  mechanical: { genericShowcase: number; fakeInstrumentTheater: number; baselineTokenClone: number; hardRejectTells: string[] };
  providerNote?: string;
}

const EXCERPT_CAP = 12_000;
const MAX_FILES = 6;

/** A mechanical count of the tells the shipped scorers find in the source text. */
export interface MechanicalTells {
  genericShowcase: number;
  fakeInstrumentTheater: number;
  baselineTokenClone: number;
  hardRejectTells: string[];
  /** Every scorer tell, prefixed with the file it was found in. */
  tells: string[];
}

/**
 * The mechanical half, always computed and always reported: it is deterministic, so a check can
 * assert the generic-vs-specific pair without a provider in the loop, and a model reading the
 * result can see which tell came from which scorer.
 */
export function mechanicalCraftTells(sources: Map<string, string>): MechanicalTells {
  const tells: string[] = [];
  let genericShowcase = 0;
  let fakeInstrumentTheater = 0;
  let baselineTokenClone = 0;
  for (const [file, body] of sources) {
    const generic = genericShowcaseScore(body);
    genericShowcase += generic.score;
    for (const tell of generic.tells) tells.push(`${file}: ${tell}`);
    const theater = fakeInstrumentTheaterScore(body);
    fakeInstrumentTheater += theater.score;
    for (const tell of theater.tells) tells.push(`${file}: ${tell}`);
    const clone = baselineTokenCloneScore(body);
    baselineTokenClone += clone.score;
    for (const tell of clone.tells) tells.push(`${file}: ${tell}`);
  }
  // The shipped signature is `(htmlContents, ev?)`; `ev` is optional and is used only for the
  // delta-revision exemption, so the mechanical call passes no evidence at all.
  const hard = assessHardCraftRejects(sources);
  const hardRejectTells = hard.ok ? [] : [String(hard.message || "")].filter(Boolean);
  for (const tell of hardRejectTells) tells.push(`hard-reject: ${tell}`);
  return { genericShowcase, fakeInstrumentTheater, baselineTokenClone, hardRejectTells, tells: [...new Set(tells)] };
}

/**
 * THE CRITERIA THE EVIDENCE CANNOT SETTLE.
 *
 * Two sources, and both are facts rather than guesses:
 *
 *  1. The MODEL's own answer — every criterion it names as uncheckable, with its stated reason.
 *     This is the half that keeps the report honest when the model is the one being reviewed.
 *  2. A mechanical floor, applied only when the model produced nothing usable: a criterion that
 *     names visual/interactive surface with NO render evidence attached, or with only a `current`
 *     ref and no pre-edit reference for a before/after claim, is unproven from source alone — the
 *     same rule `CRAFT_SYSTEM` already states ("Source code proves implementation structure, not
 *     pixels or behavior").
 */
export function uncheckableCriteria(
  criteria: string[],
  evidence: RenderEvidenceRefs,
  providerVision: boolean,
  currentPixelCount?: number,
): UncheckedClaim[] {
  const out: UncheckedClaim[] = [];
  const current = evidence.current.length;
  const before = evidence.before.length;
  for (const criterion of criteria.map((entry) => String(entry || "").trim()).filter(Boolean)) {
    const visual = /\b(visual|pixel|render|layout|design|look|looks|colour|color|typograph|spacing|readab|responsive|viewport|screenshot|impressive|beautiful|polish|contrast|hierarch)/i.test(criterion);
    const interactive = /\b(interaction|interactive|click|hover|scroll|navigat|transition|animat|motion|state|behaviour|behavior|responsive|keyboard|drag|menu)/i.test(criterion);
    if (visual && current === 0) {
      out.push({
        claim: criterion,
        why:
          "a visual criterion with no render evidence attached: no screenshot, video or browser state " +
          "exists for this run, so this is unproven from source alone. Evidence required: at least one " +
          "post-write render (inspect_artifact / verify_ui) of the artifact this criterion is about.",
      });
      continue;
    }
    if (visual && !providerVision) {
      out.push({
        claim: criterion,
        why:
          `render evidence exists (${current} ref(s)) but the provider in use cannot accept images, so the ` +
          "pixels were never read by the judge — this criterion is judged from source alone. Evidence " +
          "required: a vision-capable provider, or a mechanical observation that does not need pixels.",
      });
      continue;
    }
    if (visual && currentPixelCount === 0) {
      out.push({ claim: criterion,
        why: "Current references exist but no current pixels reached a completed artifact review. Recheck with a readable render within the receiver limits." });
      continue;
    }
    // This review receives image paths, never the browser executor's outcome.
    // Static viewport coverage cannot certify an operation or transition.
    if (interactive) {
      out.push({
        claim: criterion,
        why:
          "This image review cannot confirm the intended interaction. Check the browser trace and " +
          "the relevant before and after states for this revision. A submitted action or a pixel " +
          "difference alone cannot prove clicks, navigation, persistence or animation.",
      });
      continue;
    }
    if (/\b(before|after|regress|improve|parity|delta|kept|preserv)/i.test(criterion) && current > 0 && before === 0) {
      out.push({
        claim: criterion,
        why:
          "a before/after criterion with no pre-edit render reference: only the current state exists, so a " +
          "regression or improvement cannot be judged. Evidence required: the pre-edit capture of the " +
          "living artifact (the run's own before-shot, or a re-shoot of the previous revision).",
      });
    }
  }
  return out;
}

/** Read the artifact sources this call may judge, with every refusal stated. */
function readSources(
  root: string,
  artifact: string,
  files: string[],
): { sources: Map<string, string>; refs: Array<{ path: string; reason: string }> } {
  const sources = new Map<string, string>();
  const refs: Array<{ path: string; reason: string }> = [];
  const candidates: string[] = [];
  const add = (value: string): void => {
    const trimmed = String(value || "").trim();
    if (!trimmed || candidates.includes(trimmed)) return;
    candidates.push(trimmed);
  };
  if (artifact && !/^https?:\/\//i.test(artifact)) {
    const abs = path.resolve(root, artifact);
    add(abs);
    // An artifact named as a directory contributes the HTML entry inside it.
    try {
      if (fs.statSync(abs).isDirectory()) {
        for (const name of fs.readdirSync(abs).sort()) {
          if (/\.(?:html?|xhtml)$/i.test(name)) add(path.join(abs, name));
        }
      }
    } catch { /* the path may not exist; the loop below states that */ }
  }
  for (const file of files) add(path.resolve(root, file));
  for (const candidate of candidates.slice(0, MAX_FILES)) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(candidate);
    } catch {
      refs.push({ path: candidate, reason: "not on disk at this path" });
      continue;
    }
    if (!stat.isFile()) {
      refs.push({ path: candidate, reason: "not a file" });
      continue;
    }
    const ext = path.extname(candidate).toLowerCase();
    if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"].includes(ext)) {
      refs.push({ path: candidate, reason: "a raster image: pixels, not source text (it is attached to the vision judge instead)" });
      continue;
    }
    if (stat.size > 400_000) {
      refs.push({ path: candidate, reason: `${stat.size} bytes is beyond the ${EXCERPT_CAP}-char excerpt budget` });
      continue;
    }
    try {
      const body = fs.readFileSync(candidate, "utf8");
      sources.set(candidate, body.length > EXCERPT_CAP ? `${body.slice(0, EXCERPT_CAP)}\n…[truncated]` : body);
    } catch (error) {
      refs.push({ path: candidate, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { sources, refs };
}

/** Sibling HTML entry for a named artifact — context, not a second deliverable. */
function siblingEntry(root: string, artifact: string): string[] {
  if (!artifact || /^https?:\/\//i.test(artifact)) return [];
  const dir = path.dirname(path.resolve(root, artifact));
  const out: string[] = [];
  try {
    const hasIndex = fs.readdirSync(dir).some((name) => /^index\.html?$/i.test(name));
    if (hasIndex) out.push(path.join(dir, "index.html"));
  } catch { /* no directory: nothing to add */ }
  return out;
}

function asStringList(value: unknown, cap: number): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => String(entry ?? "").trim()).filter(Boolean).slice(0, cap);
}

const JUDGE_SYSTEM = [
  CRAFT_SYSTEM,
  "",
  "## THE QUESTION YOU MUST ANSWER",
  CRAFT_DISTINCTIVENESS_QUESTION,
  "",
  "## EVIDENCE COVERAGE",
  EVIDENCE_COVERAGE_RULE,
  "",
  "Return ONLY a JSON object (no markdown fence) with:",
  '  genericInstead: string — what a generic template would have produced in this artifact\'s place',
  '  specificDecisions: string[] — the concrete decisions, constraints or observations only this work has (empty is a real answer)',
  '  tells: string[] — concrete places where the work is unproven, generic, or asserted rather than shown',
  '  uncheckedClaims: [{claim: string, why: string}] — each criterion you could NOT check, and the evidence that would be required',
  '  rationale: string — the smallest useful next action',
].join("\n");

interface ModelVerdict {
  genericInstead: string;
  specificDecisions: string[];
  tells: string[];
  uncheckedClaims: UncheckedClaim[];
}

function parseModelVerdict(text: string): ModelVerdict | null {
  const body = String(text || "").trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
  const unchecked: UncheckedClaim[] = [];
  for (const entry of Array.isArray(parsed.uncheckedClaims) ? parsed.uncheckedClaims : []) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const claim = String(row.claim ?? "").trim();
    const why = String(row.why ?? "").trim();
    if (claim) unchecked.push({ claim, why: why || "no reason given" });
  }
  const decisions = Array.isArray(parsed.specificDecisions)
    ? parsed.specificDecisions.map((entry) => String(entry ?? "").trim()).filter(Boolean)
    : [];
  const tells = Array.isArray(parsed.tells)
    ? parsed.tells.map((entry) => String(entry ?? "").trim()).filter(Boolean)
    : [];
  const genericInstead = String(parsed.genericInstead ?? parsed.rationale ?? "").trim();
  if (!genericInstead && !decisions.length && !tells.length && !unchecked.length) return null;
  return {
    genericInstead,
    specificDecisions: decisions.slice(0, 12),
    tells: tells.slice(0, 12),
    uncheckedClaims: unchecked.slice(0, 12),
  };
}

/**
 * The whole judgment, exported so a check can exercise it without the registry.
 *
 * NEVER THROWS. Every failure is a field in the result (`providerNote`, `uncheckedClaims`, a
 * `judgedBy: "heuristic"` verdict), because this tool is advice given mid-run and an advice tool
 * that can end a turn with an exception is worse than one that answers less.
 */
export async function judgeArtifact(
  opts: {
    artifact?: string;
    files?: string[];
    criteria?: string[];
    question?: string;
    root: string;
    runId: string;
    provider?: Provider | null;
    mode?: "auto" | "on" | "off";
    signal?: AbortSignal;
  },
): Promise<{ ok: boolean; error?: string; verdict?: JudgeArtifactVerdict; output?: string }> {
  const root = path.resolve(String(opts.root || process.cwd()));
  const runId = String(opts.runId || "unknown");
  const artifact = String(opts.artifact || "").trim();
  const files = asStringList(opts.files, MAX_FILES);
  const criteria = asStringList(opts.criteria, 24);
  const question = String(opts.question || "").trim() || CRAFT_DISTINCTIVENESS_QUESTION;

  // D2 FIRST: what pixels does this run already have? Asked before anything is judged, because
  // "no render evidence supplied" must be a measured statement and never an assumption.
  const evidence = resolveRenderEvidenceRefs(root, runId);
  const providerVision = !!(opts.provider && opts.provider.capabilities?.().vision);
  // Pre-edit images have their own comparison panel. Never label them CURRENT.
  const shotPaths = evidence.current.map((ref) => ref.path);

  const wantsRenderOnly = /^https?:\/\//i.test(artifact);
  const read = readSources(root, artifact, [...files, ...siblingEntry(root, artifact)]);
  const sources = read.sources;
  if (!sources.size && !evidence.refs.length) {
    return {
      ok: false,
      error:
        "judge_artifact has nothing to judge: no readable artifact, file or criterion evidence was supplied and " +
        `this run has no render evidence either (${describeRenderEvidence(evidence).split("\n")[0]}). ` +
        "Give it the rendered path or URL, or the files you changed.",
    };
  }
  if (!sources.size && wantsRenderOnly) {
    // Exactly TWICE-ONLY, and deliberately left at 2 while the PIXEL reads below were widened: these
    // are text criteria naming the artifacts the judge could not open, not images, so a third name
    // would add prompt noise without adding a pixel to judge. The vision cost of this call is set by
    // `currentShots`/`beforeShots`/`shotPaths` below, which now carry the coverage budget.
    for (const ref of read.refs.slice(0, 2)) {
      criteria.push(`artifact ${ref.path}: ${ref.reason}`);
    }
  }

  const mechanical = mechanicalCraftTells(sources);

  /**
   * The evidence object the live craft layer reads. `verifyUiShotPaths`/`uiBeforeShotPaths` are the
   * two fields `judgeCraft`'s vision block uses, so populating them here is what makes the EXISTING
   * paired-pixel audit (`judgeVisualDelta`) run for this call — reusing it rather than re-writing it.
   */
  // THE COVERAGE BUDGET, not a fixed 2: this run may hold a whole `verify_states` matrix, and the
  // craft question is asked about what the run actually rendered. The bound and the switch that
  // reverts it both live in `media/vision-feed.ts` (`VISION_COVERAGE_LIMIT`, read through
  // `selectPrimaryViewportShots`/`loadVisionAttachments`), so this call site stays a plain budget.
  const visionShotLimit = VISION_COVERAGE_LIMIT;
  const currentShots = primaryRenderEvidencePaths({ refs: evidence.current }, visionShotLimit);
  const beforeShots = primaryRenderEvidencePaths({ refs: evidence.before }, visionShotLimit);
  const deliveryEvidence: DeliveryEvidence = {
    baselineReads: [],
    uiWrites: sources.size ? [...sources.keys()].map((abs) => path.relative(root, abs).replace(/\\/g, "/")) : [],
    reviewedAfterWrite: false,
    expectationsServed: false,
    standardServed: false,
    openUiWithoutBaseline: false,
    revisionAsk: false,
    uiBefore: new Map(),
    attachmentComposeAsk: false,
    cloneFromReference: false,
    freshBuildAsk: false,
    openUiAsk: false,
    externalResearchDone: false,
    taskGroundingDone: false,
    capsuleGroundingDone: false,
    openUiResearchCalls: 0,
    openUiResearchCallsSinceDeny: 0,
    verifyUiAfterLastWrite: currentShots.length > 0,
    finishDenyCount: 0,
    verifySinceLastStepMark: false,
    writeSinceLastStepMark: false,
    verifiedStepMarks: 0,
    todoDone: 0,
    todoTotal: 0,
    researchStance: "auto",
    taskResearchNeed: "unknown",
    taskText: criteria.join("\n"),
    ...(currentShots.length ? { verifyUiShotPaths: currentShots } : {}),
    ...(beforeShots.length ? { uiBeforeShotPaths: beforeShots, visualComparisonRequired: true } : {}),
  };

  const heuristic: CraftJudgeResult = craftJudgeHeuristic(
    deliveryEvidence,
    criteria.join("\n"),
    sources,
    undefined,
  );

  let modelVerdict: ModelVerdict | null = null;
  let currentPixelCount = 0;
  let craftResult: CraftJudgeResult | null = null;
  let providerNote = "";
  if (opts.provider && (opts.mode ?? "auto") !== "off") {
    try {
      craftResult = await judgeCraft({
        provider: opts.provider,
        mode: opts.mode ?? "auto",
        task: `${question}\n\nARTIFACT CRITERIA:\n${criteria.length ? criteria.join("\n") : "(none supplied)"}`,
        ev: deliveryEvidence,
        assessment: undefined,
        htmlContents: sources,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      const filesText = [...sources.entries()]
        .map(([file, body]) => `--- ${path.relative(root, file).replace(/\\/g, "/")} ---\n${body}`)
        .join("\n\n");
      const messages = [
        { role: "system" as const, content: JUDGE_SYSTEM },
        {
          role: "user" as const,
          content: [
            `ARTIFACT: ${artifact || "(none named)"}`,
            `CRITERIA:\n${criteria.length ? criteria.map((entry) => `- ${entry}`).join("\n") : "(none supplied: judge the artifact against the ask it was made for)"}`,
            describeRenderEvidence(evidence),
            sources.size ? `\nSOURCES:\n${filesText}` : "\nSOURCES: none supplied (render evidence only)",
          ].join("\n"),
        },
      ];
      const pixels = providerVision
        ? await loadVisionAttachments(
            shotPaths,
            path.join(root, ".clasp", "shots", runId, "craft-vision"),
            VISION_COVERAGE_LIMIT,
            { withLabels: true, budget: visionBudget(opts.provider, Math.min(shotPaths.length, VISION_COVERAGE_LIMIT)) },
          )
        : [];
      if (pixels.length) {
        messages.push({
          role: "user" as const,
          content:
            `CURRENT RENDER EVIDENCE — ${pixels.length} image(s) captured by this run, one per named ` +
            "viewport/section/state:\n" +
            visionShotLabelLines(pixels.labels || []).join("\n") +
            "\nJudge only what these pixels show; do not infer interaction from a static image.",
          attachments: pixels,
        } as unknown as (typeof messages)[number]);
      } else if (shotPaths.length && providerVision) {
        messages.push({ role: "user", content: "Current render references exist but no pixels fit this review. Mark visual criteria as unchecked." });
      }
      const result = await opts.provider.chat(messages, [], {
        signal: opts.signal,
        maxTokens: agentCompletionMaxTokens({ thinking: true, effort: "low", provider: opts.provider.name }),
        timeoutMs: agentCallTimeoutMs({ thinking: true, effort: "low", provider: opts.provider.name }),
        reasoning: { level: "low", guidance: "" },
      });
      currentPixelCount = pixels.length;
      modelVerdict = parseModelVerdict(result.text);
      if (!modelVerdict) providerNote = "the reviewer answered with text that carried no usable verdict; the mechanical tells stand alone";
    } catch (error) {
      providerNote = `semantic review unavailable: ${error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300)}`;
    }
  } else {
    providerNote = opts.provider
      ? "brain judgment is off for this run; the mechanical composition/clone-fit tells stand alone"
      : "no provider is available to this tool in this build, so the verdict is the mechanical fallback (see the report)";
  }

  const modelUnchecked = modelVerdict?.uncheckedClaims || [];
  const uncheckedClaims = [...modelUnchecked, ...uncheckableCriteria(criteria, evidence, providerVision, currentPixelCount)];
  const seenClaims = new Set<string>();
  const dedupedUnchecked = uncheckedClaims.filter((entry) => {
    const key = `${entry.claim}|${entry.why}`.toLowerCase();
    if (seenClaims.has(key)) return false;
    seenClaims.add(key);
    return true;
  });

  const modelTells = modelVerdict?.tells?.length ? modelVerdict.tells : craftResult?.tells || [];
  const tells = [...new Set([...modelTells, ...mechanical.tells, ...heuristic.tells])];

  // The EXISTING refusal path, read for what it would say — never applied to anything.
  let existingGateAdvice = { wouldRefuse: false, reason: "" };
  try {
    const gate = applyCraftTasteGate(craftResult ?? heuristic, deliveryEvidence, criteria.join("\n"));
    existingGateAdvice = { wouldRefuse: !gate.ok, reason: String(gate.message || "").slice(0, 600) };
  } catch (error) {
    existingGateAdvice = {
      wouldRefuse: false,
      reason: `the existing gate could not be evaluated here: ${error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)}`,
    };
  }

  const verdict: JudgeArtifactVerdict = {
    genericInstead:
      modelVerdict?.genericInstead?.trim() ||
      (craftResult?.rationale || "").trim() ||
      (mechanical.tells.length
        ? `a generic template would also avoid these specifics; the shipped scorers name: ${mechanical.tells.slice(0, 3).join("; ")}`
        : "no generic substitution was named by the mechanical path; the semantic reviewer did not answer"),
    specificDecisions: modelVerdict?.specificDecisions?.length ? modelVerdict.specificDecisions : [],
    tells,
    uncheckedClaims: dedupedUnchecked,
    question,
    renderEvidence: {
      refs: evidence.refs.slice(0, 12).map((ref) => ({ path: ref.rel, label: ref.label, viewport: ref.viewport, source: ref.source })),
      supplied: currentPixelCount > 0,
      providerVision,
      gaps: evidence.gaps.map((gap) => ({ source: gap.source, reason: gap.reason })),
    },
    judgedBy: modelVerdict ? "model" : craftResult?.usedModel ? "model" : "heuristic",
    existingGateAdvice,
    mechanical: {
      genericShowcase: mechanical.genericShowcase,
      fakeInstrumentTheater: mechanical.fakeInstrumentTheater,
      baselineTokenClone: mechanical.baselineTokenClone,
      hardRejectTells: mechanical.hardRejectTells,
    },
    ...(providerNote ? { providerNote } : {}),
  };

  /**
   * The model-facing text. It leads with the ADVICE framing, states the render evidence it had
   * (including the absence, verbatim), and never claims to decide anything.
   */
  const lines: string[] = [
    "CRAFT ADVICE (not a verdict — nothing here blocks or approves anything).",
    `Q: ${question}`,
  ];
  lines.push(`\nWHAT A GENERIC TEMPLATE WOULD HAVE PRODUCED INSTEAD\n${verdict.genericInstead}`);
  lines.push(
    `\nSPECIFIC DECISIONS ONLY THIS WORK MADE\n${
      verdict.specificDecisions.length ? verdict.specificDecisions.map((entry) => `- ${entry}`).join("\n") : "- (none named)"
    }`,
  );
  lines.push(
    `\nTELLS (${verdict.tells.length})\n${verdict.tells.length ? verdict.tells.map((entry) => `- ${entry}`).join("\n") : "- none found"}`,
  );
  lines.push(
    `\nCOULD NOT CHECK (${verdict.uncheckedClaims.length})\n${
      verdict.uncheckedClaims.length
        ? verdict.uncheckedClaims.map((entry) => `- ${entry.claim} — ${entry.why}`).join("\n")
        : "- every supplied criterion had evidence the judge could read"
    }`,
  );
  lines.push(
    `\nRENDER EVIDENCE USED\n${describeRenderEvidence(evidence)}${
      currentPixelCount
        ? "\n  " + currentPixelCount + " current image(s) attached to the artifact review."
        : !shotPaths.length
          ? "\n  No current render exists for this run. Source alone cannot prove a visual criterion."
          : providerVision
            ? "\n  Render references exist, but this artifact review did not complete with current pixels."
            : "\n  This provider cannot inspect the available images."
    }`,
  );
  lines.push(`\nJUDGED BY: ${verdict.judgedBy}${providerNote ? ` — ${providerNote}` : ""}`);
  if (verdict.existingGateAdvice.wouldRefuse) {
    lines.push(`\nFOR INFORMATION ONLY — the EXISTING craft gate would refuse this shape: ${verdict.existingGateAdvice.reason}`);
  }
  return { ok: true, verdict, output: lines.join("\n") };
}

/**
 * The tool declaration. An explicit argument list like every other bridge: every field the handler
 * reads is declared, because the registry strips undeclared properties.
 */
export function judgeArtifactToolDefinition(opts?: { getProvider?: () => Provider | null | undefined; mode?: () => "auto" | "on" | "off" }): ToolDefinition {
  return {
    name: "judge_artifact",
    description: JUDGE_ARTIFACT_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        artifact: {
          type: "string",
          description:
            "The rendered artifact this judgment is about: a project-relative HTML/image path, or an http(s) URL. " +
            "Its sibling index.html is used as context when one exists.",
        },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Project-relative files you changed and want judged as source (at most 6, 12000 chars each).",
        },
        criteria: {
          type: "array",
          items: { type: "string" },
          description:
            "The criteria to judge against, one per entry (the user's own words where possible). A criterion the " +
            "evidence cannot settle is returned in uncheckedClaims rather than assumed.",
        },
        question: {
          type: "string",
          description: "Override the craft question. Defaults to the system's own distinctiveness question.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    handler: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
      try {
        const judged = await judgeArtifact({
          artifact: String(args.artifact ?? ""),
          files: Array.isArray(args.files) ? (args.files as unknown[]).map(String) : [],
          criteria: Array.isArray(args.criteria) ? (args.criteria as unknown[]).map(String) : [],
          question: String(args.question ?? ""),
          root: ctx.root,
          runId: ctx.runId,
          provider: opts?.getProvider?.() ?? null,
          mode: opts?.mode?.() ?? "auto",
          signal: ctx.signal,
        });
        if (!judged.ok) return { ok: false, output: "", error: judged.error || "judge_artifact produced no verdict" };
        return {
          ok: true,
          output: judged.output || "judge_artifact produced no text",
          data: {
            verdict: judged.verdict,
            // Verbatim presence report: a caller (or a check) can tell whether the judge was blind
            // without parsing prose.
            renderEvidenceSupplied: judged.verdict?.renderEvidence.supplied === true,
            reportsNoRenderEvidence: reportsRenderBlindness(
              `${judged.verdict?.genericInstead || ""} ${(judged.verdict?.uncheckedClaims || []).map((entry) => entry.why).join(" ")}`,
            ),
            tells: judged.verdict?.tells?.length || 0,
          },
        };
      } catch (error) {
        return {
          ok: false,
          output: "",
          error: `judge_artifact failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },
    toolsets: ["core"],
    tier: "read",
    semantics: {
      purpose: JUDGE_ARTIFACT_DESCRIPTION,
      prerequisites: [],
      authority: ["read"],
      evidenceType: ["semantic-audit", "render"],
      sideEffects: ["none"],
      resultShape:
        "{genericInstead, specificDecisions[], tells[], uncheckedClaims[{claim, why}], renderEvidence, judgedBy} — advice only",
    },
  };
}

/**
 * Registration seam for the `craft-review` capability.
 *
 * The tool is registered WHEN THE CAPABILITY ACTIVATES, which is what keeps it off every turn's
 * schema until the model asks for it: `craft-review` is not in the default lease, so the tool lease
 * the prompt pays for is unchanged (no new always-served tool).
 */
export function registerJudgeArtifactTool(
  registry: Registry,
  opts?: { getProvider?: () => Provider | null | undefined; mode?: () => "auto" | "on" | "off" },
): void {
  registry.register(judgeArtifactToolDefinition(opts), { owner: "core" });
}

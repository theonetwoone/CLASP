// Opt-in multi-pass research: model-planned questions, fetched evidence,
// claim-level synthesis, provenance validation, and one bounded gap-closing pass.

import { asBool, parseJsonObject } from "../agent/brain-judgment";
import type { ModelDose } from "../memory/field";
import { normalizeReasoningConfig } from "../kernel/contracts";
import type { ChatMessage, Provider } from "../providers/types";
import {
  agentCallTimeoutMs,
  agentCompletionMaxTokens,
  type ReasoningEffort,
} from "../providers/reasoning";
import {
  buildResearchBrief,
  type ResearchBriefOpts,
  type ResearchBriefResult,
} from "./brief";
import {
  MAX_RESEARCH_NEEDS,
  deriveNeeds,
  matchNeedForQuery,
  nextRoundQueries,
  renderSatisfactionReceipt,
  scoreSatisfaction,
  sourcesFromBriefText,
  type ResearchNeed,
  type ResearchSource,
  type SatisfactionReport,
} from "./satisfaction";

export interface DeepResearchQuestion {
  query: string;
  purpose: string;
}

export interface DeepResearchClaim {
  claim: string;
  status: "supported" | "contested" | "uncertain";
  confidence: number;
  evidenceUrls: string[];
  /** Fresh evidence-entailment pass, independent of the synthesis response. */
  auditVerdict?: "supported" | "contradicted" | "insufficient";
  auditRationale?: string;
}

export interface DeepResearchResult {
  ok: boolean;
  report: string;
  answer: string;
  questions: DeepResearchQuestion[];
  claims: DeepResearchClaim[];
  contradictions: string[];
  gaps: string[];
  nextQueries: string[];
  sufficient: boolean;
  pagesFetched: number;
  fetchedUrls: string[];
  /** The needs this run declared (proportional to the ask), and whether each was closed. */
  needs: SatisfactionReport["needs"];
  /** The full satisfaction bar report: classes, independence, open needs, stop reason. */
  satisfaction: SatisfactionReport;
  /** How many research rounds were run (1 = first pass only). */
  rounds: number;
  error?: string;
}

interface Synthesis {
  answer: string;
  claims: DeepResearchClaim[];
  contradictions: string[];
  gaps: string[];
  nextQueries: string[];
  sufficient: boolean;
  usedModel: boolean;
}

export function enforceDeepResearchSufficiency(input: {
  modelSufficient: boolean;
  answer: string;
  claims: DeepResearchClaim[];
  nextQueries: string[];
}): { sufficient: boolean; structuralGap?: string } {
  if (!input.modelSufficient) return { sufficient: false };
  if (!input.answer.trim()) {
    return {
      sufficient: false,
      structuralGap: "Sufficiency downgraded: synthesis produced no substantive answer.",
    };
  }
  const evidenced = input.claims.filter(
    (claim) =>
      (claim.status === "supported" || claim.status === "contested") &&
      claim.evidenceUrls.length > 0,
  );
  if (!evidenced.length) {
    return {
      sufficient: false,
      structuralGap:
        "Sufficiency downgraded: no supported/contested claim retained a fetched evidence URL.",
    };
  }
  if (input.nextQueries.length > 0) {
    return {
      sufficient: false,
      structuralGap:
        "Sufficiency downgraded: the synthesis still named high-value gap-closing queries.",
    };
  }
  return { sufficient: true };
}

const PLAN_SYSTEM = [
  "You plan a bounded deep-research run.",
  "Return ONLY JSON: questions:[{query,purpose}], decisionCriteria:string[], needs:[{question,criterion,requirePrimary,minIndependentSources,subjectDomains}].",
  "Questions must be non-overlapping, decision-relevant, and searchable.",
  "Include contrary evidence or failure modes when material.",
  "Do not add generic background questions that will not change the answer.",
  "decisionCriteria are the things the ANSWER must establish to satisfy the ask; one per thing the ask actually requires (each option compared, each constraint, each figure).",
  "needs are the sources that would close those criteria: one searchable question each, plus whether a PRIMARY source is required (the subject's own docs/spec/release/dataset/filing), how many INDEPENDENT sources must agree (2 unless one authoritative primary settles it), and any subjectDomains you know to be the subject's own site.",
].join("\n");

const SYNTHESIS_SYSTEM = [
  "You synthesize a deep-research evidence packet.",
  "Return ONLY JSON with:",
  "answer:string",
  "claims:[{claim,status:supported|contested|uncertain,confidence:0..1,evidenceUrls:string[]}]",
  "contradictions:string[]",
  "gaps:string[]",
  "nextQueries:string[]",
  "sufficient:bool",
  "Use only facts present in FETCHED EVIDENCE. Search snippets alone are not evidence.",
  "Every supported claim must cite one or more exact Source URLs from the packet.",
  "Separate disagreement from missing evidence. Prefer uncertainty over invention.",
  "nextQueries are only high-value queries capable of closing a named gap.",
].join("\n");

const CLAIM_AUDIT_SYSTEM = [
  "You are a fresh adversarial claim/evidence auditor.",
  "Return ONLY JSON: audits:[{index:number,verdict:supported|contradicted|insufficient,rationale:string,evidenceUrls:string[]}].",
  "Judge whether the exact claim is entailed by FETCHED EVIDENCE, not whether its cited URL merely exists.",
  "Use contradicted when the evidence states a materially incompatible fact (for example YIQ versus OKLab).",
  "Use insufficient when the packet does not actually establish the claim or only a search snippet/title suggests it.",
  "Do not use outside knowledge. Prefer insufficient over charitable inference.",
  "Every supported verdict must cite exact Source URLs present in the packet.",
].join("\n");

function compactString(value: unknown, max = 500): string {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function stringList(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((v) => compactString(v)).filter(Boolean).slice(0, max);
}

function settings(effort: ModelDose): {
  questionCap: number;
  pagesPerQuestion: number;
  packetChars: number;
  maxTokens: number;
  followUps: number;
} {
  if (effort === "compact") {
    return { questionCap: 2, pagesPerQuestion: 3, packetChars: 22_000, maxTokens: 900, followUps: 0 };
  }
  if (effort === "detailed") {
    return { questionCap: 6, pagesPerQuestion: 5, packetChars: 70_000, maxTokens: 1_800, followUps: 2 };
  }
  return { questionCap: 4, pagesPerQuestion: 4, packetChars: 42_000, maxTokens: 1_300, followUps: 1 };
}

async function planQuestions(opts: {
  provider: Provider;
  question: string;
  /** The run's own ask, so the plan is proportional to it and not only to the search question. */
  ask?: string;
  effort: ModelDose;
  signal?: AbortSignal;
}): Promise<{ questions: DeepResearchQuestion[]; criteria: string[]; declaredNeeds: Array<Partial<ResearchNeed> & { question?: string }> }> {
  const cfg = settings(opts.effort);
  try {
    const result = await opts.provider.chat(
      [
        { role: "system", content: PLAN_SYSTEM },
        {
          role: "user",
          content:
            `Research question:\n${opts.question.slice(0, 12_000)}\n\n` +
            (opts.ask && opts.ask.trim() && opts.ask.trim() !== opts.question.trim()
              ? `This research serves the run's ask — every requirement in it that needs external facts must be covered by a criterion:\n${opts.ask.slice(0, 6_000)}\n\n`
              : "") +
            `Produce at most ${cfg.questionCap} questions for ${opts.effort} effort.`,
        },
      ],
      [],
      {
        signal: opts.signal,
        reasoning: { level: "off", guidance: "" },
        maxTokens: Math.max(900, Math.min(1_200, cfg.maxTokens)),
      },
    );
    const parsed = parseJsonObject(result.text);
    const raw = Array.isArray(parsed?.questions) ? parsed.questions : [];
    const seen = new Set<string>();
    const questions: DeepResearchQuestion[] = [];
    for (const item of raw) {
      const row = item && typeof item === "object" ? item as Record<string, unknown> : {};
      const query = compactString(row.query, 700);
      const key = query.toLowerCase();
      if (!query || seen.has(key)) continue;
      seen.add(key);
      questions.push({ query, purpose: compactString(row.purpose, 500) });
      if (questions.length >= cfg.questionCap) break;
    }
    const criteria = stringList(parsed?.decisionCriteria, MAX_RESEARCH_NEEDS * 2);
    const declaredNeeds = (Array.isArray(parsed?.needs) ? parsed.needs : [])
      .slice(0, MAX_RESEARCH_NEEDS)
      .map((item) => {
        const row = item && typeof item === "object" ? item as Record<string, unknown> : {};
        return {
          question: compactString(row.question, 700),
          ...(row.id !== undefined ? { id: compactString(row.id, 40) } : {}),
          ...(row.criterion !== undefined ? { criterion: compactString(row.criterion, 300) } : {}),
          requirePrimary: asBool(row.requirePrimary),
          ...(Number.isFinite(Number(row.minIndependentSources))
            ? { minIndependentSources: Number(row.minIndependentSources) }
            : {}),
          ...(Array.isArray(row.subjectDomains) ? { subjectDomains: stringList(row.subjectDomains, 4) } : {}),
        };
      })
      .filter((need) => !!need.question);
    if (questions.length || declaredNeeds.length) return { questions, criteria, declaredNeeds };
  } catch {
    // The original question is a safe, useful fallback.
  }
  return {
    questions: [{ query: opts.question.slice(0, 700), purpose: "Answer the user's research question" }],
    criteria: [],
    declaredNeeds: [],
  };
}

function canonicalUrl(value: string): string {
  try {
    const u = new URL(value);
    u.hash = "";
    return u.toString().replace(/\/$/, "");
  } catch {
    return value.trim().replace(/\/$/, "");
  }
}

function validateClaims(value: unknown, fetchedUrls: string[], max = 24): DeepResearchClaim[] {
  if (!Array.isArray(value)) return [];
  const allowed = new Map(fetchedUrls.map((url) => [canonicalUrl(url), url]));
  const out: DeepResearchClaim[] = [];
  for (const item of value.slice(0, max)) {
    const row = item && typeof item === "object" ? item as Record<string, unknown> : {};
    const claim = compactString(row.claim, 1_200);
    if (!claim) continue;
    const urls = Array.isArray(row.evidenceUrls)
      ? row.evidenceUrls
          .map((url) => allowed.get(canonicalUrl(String(url))))
          .filter((url): url is string => !!url)
      : [];
    const evidenceUrls = [...new Set(urls)].slice(0, 8);
    const rawStatus = String(row.status || "uncertain").toLowerCase();
    let status: DeepResearchClaim["status"] =
      rawStatus === "supported" || rawStatus === "contested" ? rawStatus : "uncertain";
    // Semantic judgment is model-owned; code enforces provenance only.
    if ((status === "supported" || status === "contested") && evidenceUrls.length === 0) {
      status = "uncertain";
    }
    const rawConfidence = Number(row.confidence);
    const confidence = Number.isFinite(rawConfidence)
      ? Math.max(0, Math.min(1, rawConfidence))
      : status === "supported" ? 0.7 : 0.4;
    out.push({ claim, status, confidence, evidenceUrls });
  }
  return out;
}

function evidencePacket(question: string, briefs: Array<{ question: DeepResearchQuestion; result: ResearchBriefResult }>, cap: number): string {
  const heading = `# USER RESEARCH QUESTION\n${question}`;
  const lanes = briefs.map(({ question: q, result }, index) => {
    const evidence = result.brief.split(/## Fetched evidence[^\n]*/i)[1]?.split(/## Gaps/i)[0] || "";
    const pageBlocks = evidence
      .split(/\n(?=###\s)/)
      .map((block) => block.trim())
      .filter((block) => /^###\s/m.test(block) && /^Source:\s*https?:\/\//m.test(block));
    return { q, index, pageBlocks: pageBlocks.length ? pageBlocks : [result.brief] };
  });
  const totalPages = Math.max(1, lanes.reduce((sum, lane) => sum + lane.pageBlocks.length, 0));
  const available = Math.max(4_000, cap - heading.length - lanes.length * 240);
  const pageShare = Math.max(900, Math.floor(available / totalPages));
  const parts = lanes.map(({ q, index, pageBlocks }) => {
    const laneHead = [
      `## SUBQUESTION ${index + 1}: ${q.query}`,
      q.purpose ? `Purpose: ${q.purpose}` : "",
    ].filter(Boolean).join("\n");
    // Give every fetched page a bounded share; a global slice would silently
    // discard later (often contradictory) lanes at standard/detailed effort.
    return `${laneHead}\n${pageBlocks.map((block) => block.slice(0, pageShare)).join("\n\n")}`;
  });
  return [heading, ...parts].join("\n\n").slice(0, cap);
}

async function auditClaimEntailment(opts: {
  provider: Provider;
  packet: string;
  claims: DeepResearchClaim[];
  fetchedUrls: string[];
  effort: ModelDose;
  signal?: AbortSignal;
}): Promise<{
  claims: DeepResearchClaim[];
  gaps: string[];
  contradictions: string[];
  usedModel: boolean;
}> {
  if (!opts.claims.length) {
    return {
      claims: [],
      gaps: ["Claim audit could not run because synthesis produced no claims."],
      contradictions: [],
      usedModel: false,
    };
  }
  const claimList = opts.claims
    .map((claim, index) => `${index}. [${claim.status}] ${claim.claim}\n   cited: ${claim.evidenceUrls.join(" | ") || "(none)"}`)
    .join("\n");
  try {
    const reasoningEffort: ReasoningEffort =
      opts.effort === "detailed" ? "high" : opts.effort === "compact" ? "low" : "medium";
    const reasoning = normalizeReasoningConfig(undefined, { thinking: true, reasoningEffort });
    const result = await opts.provider.chat(
      [
        { role: "system", content: CLAIM_AUDIT_SYSTEM },
        {
          role: "user",
          content: `${opts.packet}\n\n# CLAIMS TO AUDIT\n${claimList}`.slice(0, 82_000),
        },
      ],
      [],
      {
        signal: opts.signal,
        reasoning,
        maxTokens: agentCompletionMaxTokens({
          thinking: true,
          effort: reasoningEffort,
          provider: opts.provider.name,
        }),
        timeoutMs: agentCallTimeoutMs({
          thinking: true,
          effort: reasoningEffort,
          provider: opts.provider.name,
        }),
      },
    );
    const parsed = parseJsonObject(result.text);
    const raw = Array.isArray(parsed?.audits) ? parsed.audits : [];
    const byIndex = new Map<number, Record<string, unknown>>();
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const index = Math.floor(Number(row.index));
      if (index >= 0 && index < opts.claims.length && !byIndex.has(index)) {
        byIndex.set(index, row);
      }
    }
    if (byIndex.size !== opts.claims.length) throw new Error("claim audit omitted one or more claims");

    const allowed = new Map(opts.fetchedUrls.map((url) => [canonicalUrl(url), url]));
    const gaps: string[] = [];
    const contradictions: string[] = [];
    const claims = opts.claims.map((claim, index) => {
      const row = byIndex.get(index)!;
      const rawVerdict = String(row.verdict || "insufficient").toLowerCase();
      const verdict: NonNullable<DeepResearchClaim["auditVerdict"]> =
        rawVerdict === "supported" || rawVerdict === "contradicted"
          ? rawVerdict
          : "insufficient";
      const rationale = compactString(row.rationale, 800) || "fresh claim audit supplied no rationale";
      const evidenceUrls = Array.isArray(row.evidenceUrls)
        ? [...new Set(
            row.evidenceUrls
              .map((url) => allowed.get(canonicalUrl(String(url))))
              .filter((url): url is string => !!url),
          )].slice(0, 8)
        : [];
      const actuallySupported = verdict === "supported" && evidenceUrls.length > 0;
      if (!actuallySupported && claim.status !== "uncertain") {
        const note = `Claim audit ${verdict}: ${claim.claim} - ${rationale}`;
        if (verdict === "contradicted") contradictions.push(note);
        else gaps.push(note);
      }
      return {
        ...claim,
        status: actuallySupported ? claim.status : "uncertain" as const,
        confidence: actuallySupported ? claim.confidence : Math.min(claim.confidence, 0.45),
        evidenceUrls: actuallySupported ? evidenceUrls : claim.evidenceUrls,
        auditVerdict: actuallySupported ? "supported" as const : verdict,
        auditRationale: rationale,
      };
    });
    return { claims, gaps, contradictions, usedModel: true };
  } catch {
    return {
      claims: opts.claims.map((claim) => ({
        ...claim,
        status: "uncertain" as const,
        confidence: Math.min(claim.confidence, 0.35),
        auditVerdict: "insufficient" as const,
        auditRationale: "fresh claim/evidence audit unavailable or malformed",
      })),
      gaps: ["Fresh claim/evidence audit unavailable; supported synthesis claims were downgraded to uncertain."],
      contradictions: [],
      usedModel: false,
    };
  }
}

async function synthesize(opts: {
  provider: Provider;
  question: string;
  effort: ModelDose;
  briefs: Array<{ question: DeepResearchQuestion; result: ResearchBriefResult }>;
  fetchedUrls: string[];
  signal?: AbortSignal;
}): Promise<Synthesis> {
  const cfg = settings(opts.effort);
  const packet = evidencePacket(opts.question, opts.briefs, cfg.packetChars);
  try {
    const reasoningEffort: ReasoningEffort =
      opts.effort === "detailed" ? "high" : opts.effort === "compact" ? "low" : "medium";
    const reasoning = normalizeReasoningConfig(undefined, { thinking: true, reasoningEffort });
    const messages: ChatMessage[] = [
      { role: "system", content: SYNTHESIS_SYSTEM },
      { role: "user", content: packet },
    ];
    const result = await opts.provider.chat(messages, [], {
      signal: opts.signal,
      reasoning,
      maxTokens: agentCompletionMaxTokens({
        thinking: true,
        effort: reasoningEffort,
        provider: opts.provider.name,
      }),
      timeoutMs: agentCallTimeoutMs({
        thinking: true,
        effort: reasoningEffort,
        provider: opts.provider.name,
      }),
    });
    const parsed = parseJsonObject(result.text);
    if (!parsed) throw new Error("no synthesis JSON");
    const answer = compactString(parsed.answer, 12_000);
    const claims = validateClaims(parsed.claims, opts.fetchedUrls);
    const nextQueries = stringList(parsed.nextQueries, 8);
    const gaps = stringList(parsed.gaps, 12);
    const integrity = enforceDeepResearchSufficiency({
      modelSufficient: asBool(parsed.sufficient),
      answer,
      claims,
      nextQueries,
    });
    if (integrity.structuralGap) gaps.push(integrity.structuralGap);
    const audit = await auditClaimEntailment({
      provider: opts.provider,
      packet,
      claims,
      fetchedUrls: opts.fetchedUrls,
      effort: opts.effort,
      signal: opts.signal,
    });
    const auditedSupported = audit.claims.some(
      (claim) =>
        (claim.status === "supported" || claim.status === "contested") &&
        claim.auditVerdict === "supported" &&
        claim.evidenceUrls.length > 0,
    );
    return {
      answer,
      claims: audit.claims,
      contradictions: [...stringList(parsed.contradictions, 12), ...audit.contradictions].slice(0, 18),
      gaps: [...gaps, ...audit.gaps].slice(0, 18),
      nextQueries,
      sufficient: integrity.sufficient && audit.usedModel && auditedSupported && audit.gaps.length === 0,
      usedModel: true,
    };
  } catch {
    return {
      answer: "The fetched evidence is available below, but the claim-level synthesis pass was unavailable.",
      claims: [],
      contradictions: [],
      gaps: ["Model synthesis unavailable; inspect the fetched source evidence before drawing conclusions."],
      nextQueries: [],
      sufficient: false,
      usedModel: false,
    };
  }
}

function renderReport(opts: {
  question: string;
  effort: ModelDose;
  questions: DeepResearchQuestion[];
  synthesis: Synthesis;
  fetchedUrls: string[];
  pagesFetched: number;
  fetchGaps: string[];
  satisfaction: SatisfactionReport;
}): string {
  const { synthesis } = opts;
  const claims = synthesis.claims.length
    ? synthesis.claims.map((claim, index) => [
        `${index + 1}. **${claim.status.toUpperCase()}** (${Math.round(claim.confidence * 100)}%) - ${claim.claim}`,
        claim.evidenceUrls.length
          ? `   Evidence: ${claim.evidenceUrls.join(" | ")}`
          : "   Evidence: no fetched source URL validated",
        `   Fresh entailment audit: ${claim.auditVerdict || "not-run"}${claim.auditRationale ? ` - ${claim.auditRationale}` : ""}`,
      ].join("\n"))
    : ["- No claim ledger was produced."];
  const gaps = [...new Set([...synthesis.gaps, ...opts.fetchGaps])];
  return [
    "# DEEP RESEARCH REPORT",
    `Question: ${opts.question}`,
    `Effort: ${opts.effort} | Subquestions: ${opts.questions.length} | Pages fetched: ${opts.pagesFetched}`,
    "",
    renderSatisfactionReceipt(opts.satisfaction),
    "",
    "## Answer",
    synthesis.answer || "Evidence was gathered, but no reliable answer was synthesized.",
    "",
    "## Claim / evidence ledger",
    ...claims,
    "",
    "## Contradictions",
    ...(synthesis.contradictions.length ? synthesis.contradictions.map((x) => `- ${x}`) : ["- (none identified)"]),
    "",
    "## Remaining gaps",
    ...(gaps.length ? gaps.map((x) => `- ${x}`) : ["- (none identified)"]),
    "",
    "## Recommended bounded follow-ups",
    ...(synthesis.nextQueries.length
      ? synthesis.nextQueries.map((x) => `- ${x}`)
      : ["- (none; the current evidence packet closed the model-named queries)"]),
    "",
    "## Sources actually fetched",
    ...(opts.fetchedUrls.length ? opts.fetchedUrls.map((url) => `- ${url}`) : ["- (none)"]),
    "",
    `Sufficiency: ${
      synthesis.sufficient && opts.satisfaction.sufficient
        ? "sufficient — the claim audit passed AND every declared need is closed by independent evidence"
        : "not fully sufficient; preserve the named uncertainty"
    }.`,
    "Only durable, source-grounded findings should be saved as research capsules. Do not capsule uncertain claims as facts.",
  ].join("\n");
}

export async function runDeepResearch(opts: {
  question: string;
  /**
   * The run's own ask. Served to the planner so the declared needs are proportional to what the task
   * actually requires (each option compared, each constraint, each figure) instead of to the wording of
   * one search query.
   */
  ask?: string;
  urls?: string[];
  /**
   * Treat explicit URLs as the complete evidence packet. Default false: URLs
   * seed the first pass and detailed/standard effort may search for a bounded
   * follow-up when the synthesis names a resolvable gap.
   */
  frozenCorpus?: boolean;
  effort: ModelDose;
  provider: Provider;
  allowlist?: string[];
  browserSearch?: ResearchBriefOpts["browserSearch"];
  browseTextFn?: ResearchBriefOpts["browseTextFn"];
  searchFn?: ResearchBriefOpts["searchFn"];
  fetchFn?: ResearchBriefOpts["fetchFn"];
  extraSeedUrls?: string[];
  signal?: AbortSignal;
}): Promise<DeepResearchResult> {
  const question = opts.question.trim();
  if (!question) {
    const empty = scoreSatisfaction({ needs: [], sources: [], stopReason: "no-evidence" });
    return {
      ok: false,
      report: "",
      answer: "",
      questions: [],
      claims: [],
      contradictions: [],
      gaps: [],
      nextQueries: [],
      sufficient: false,
      pagesFetched: 0,
      fetchedUrls: [],
      needs: [],
      satisfaction: empty,
      rounds: 0,
      error: "question is empty",
    };
  }
  const cfg = settings(opts.effort);
  const planned = await planQuestions({
    provider: opts.provider,
    question,
    ...(opts.ask ? { ask: opts.ask } : {}),
    effort: opts.effort,
    signal: opts.signal,
  });
  const explicitSeeds = (opts.urls ?? []).some((url) =>
    /^https?:\/\//i.test(String(url).trim())
  );
  // Reproducible calibration/eval callers can freeze an explicit packet. In
  // ordinary research, explicit URLs are trusted starting evidence—not an
  // implicit order to stop when that packet exposes a resolvable gap.
  const frozenCorpus = explicitSeeds && opts.frozenCorpus === true;
  const questions: DeepResearchQuestion[] = explicitSeeds
    ? [{
        query: question.slice(0, 700),
        purpose: [
          "Synthesize only the explicitly supplied source corpus.",
          ...planned.questions.map((item) => `${item.query}${item.purpose ? ` (${item.purpose})` : ""}`),
        ].join(" ").slice(0, 2_000),
      }]
    : planned.questions;
  /**
   * THE DECLARED NEEDS are what make research proportional to the ask: every decision criterion the
   * planner named must be covered, every planned question gets a need, and each need carries its own
   * evidence floor (independent sources, primary required). A frozen corpus is synthesised only, so its
   * bar is the caller's explicit packet — still scored, never silently assumed sufficient.
   */
  const needs = deriveNeeds({
    questions: explicitSeeds ? [{ query: question.slice(0, 700) }] : planned.questions,
    criteria: explicitSeeds ? [] : planned.criteria,
    declared: explicitSeeds ? [] : planned.declaredNeeds,
    effort: opts.effort,
  }).needs;
  const needForQuestion = (query: string): ResearchNeed | undefined =>
    needs.length ? matchNeedForQuery(query, needs) : undefined;
  const briefs: Array<{ question: DeepResearchQuestion; result: ResearchBriefResult; round: number }> = [];
  const sources: ResearchSource[] = [];
  const seenSourceUrls = new Set<string>();

  const researchOne = async (q: DeepResearchQuestion, index: number, round: number, needId?: string): Promise<number> => {
    const result = await buildResearchBrief({
      question: q.query,
      designTask: opts.ask,
      urls: index === 0 ? opts.urls : undefined,
      maxHits: Math.max(6, cfg.pagesPerQuestion + 2),
      maxPages: cfg.pagesPerQuestion,
      allowlist: opts.allowlist,
      browserSearch: opts.browserSearch,
      browseTextFn: opts.browseTextFn,
      searchFn: opts.searchFn,
      fetchFn: opts.fetchFn,
      // Catalog seeds are only a first-pass fallback when the caller did not
      // supply a corpus. Injecting them into explicit source audits or their
      // gap-directed follow-ups contaminates evidence with unrelated defaults.
      extraSeedUrls: index === 0 && round === 1 && !explicitSeeds ? opts.extraSeedUrls : undefined,
      expandThinSeeds: index !== 0 || !explicitSeeds,
    });
    briefs.push({ question: q, result, round });
    const need = needId ? needs.find((item) => item.id === needId) : needForQuestion(q.query);
    const classified = sourcesFromBriefText(result.brief, {
      ...(need ? { needId: need.id } : {}),
      round,
      ...(need?.subjectDomains.length ? { subjectDomains: need.subjectDomains } : {}),
    });
    let fresh = 0;
    for (const source of classified) {
      const key = source.url.replace(/#.*$/, "").replace(/\/$/, "");
      // A URL already fetched in an earlier round is not new evidence, and re-scoring it as if it were
      // is how a "further round" turns into the same page counted twice.
      if (seenSourceUrls.has(key)) continue;
      seenSourceUrls.add(key);
      sources.push(source);
      fresh += 1;
    }
    return fresh;
  };
  let round = 1;
  for (let index = 0; index < questions.length; index += 1) {
    await researchOne(questions[index], index, round);
  }

  const usable = () => briefs.filter((entry) => entry.result.ok && entry.result.pagesFetched > 0);
  let fetchedUrls = [...new Set(usable().flatMap((entry) => entry.result.fetchedUrls))];
  if (fetchedUrls.length === 0) {
    const fetchGaps = briefs.flatMap((entry) => entry.result.gaps);
    const satisfaction = scoreSatisfaction({ needs, sources, stopReason: "no-evidence", rounds: round });
    return {
      ok: false,
      report: "",
      answer: "",
      questions,
      claims: [],
      contradictions: [],
      gaps: fetchGaps,
      nextQueries: [],
      sufficient: false,
      pagesFetched: 0,
      fetchedUrls: [],
      needs: satisfaction.needs,
      satisfaction,
      rounds: round,
      error: briefs.map((entry) => entry.result.error).filter(Boolean).join("; ") || "deep research fetched no usable source evidence",
    };
  }
  let synthesis = await synthesize({
    provider: opts.provider,
    question,
    effort: opts.effort,
    briefs: usable(),
    fetchedUrls,
    signal: opts.signal,
  });
  /**
   * SCORE THE RUN against its own needs, then KEEP GOING on the gaps it named — not only when the
   * synthesis happens to volunteer a query. The audit of 2026-09-29 found that the old single follow-up
   * pass ran only if `synthesis.nextQueries` was non-empty, so a model that declared itself satisfied on
   * one weak page ended the run there. Now every open need produces its own closing query, and the round
   * loop stops on satisfaction, on no new sources (more of the same search would repeat it), or on the
   * effort's round cap — always with the reason reported.
   */
  const score = (stopReason?: SatisfactionReport["stopReason"]) =>
    scoreSatisfaction({
      needs,
      sources,
      claims: synthesis.claims.map((claim) => ({ claim: claim.claim, status: claim.status, evidenceUrls: claim.evidenceUrls })),
      ...(stopReason ? { stopReason } : {}),
      rounds: round,
    });
  let satisfaction = score();
  const maxRounds = Math.max(1, cfg.followUps + 1);
  let stopReason: SatisfactionReport["stopReason"] = satisfaction.sufficient
    ? "satisfied"
    : maxRounds <= 1
      ? "round-cap"
      : "unmet-needs";
  const tried = new Set(questions.map((query) => query.query.toLowerCase()));
  while (!frozenCorpus && !satisfaction.sufficient && round < maxRounds && cfg.followUps > 0) {
    const wanted = [...nextRoundQueries(satisfaction, cfg.followUps), ...synthesis.nextQueries]
      .map((query) => String(query || "").trim())
      .filter((query) => query && !tried.has(query.toLowerCase()));
    const deduped: string[] = [];
    for (const query of wanted) {
      if (deduped.some((existing) => existing.toLowerCase() === query.toLowerCase())) continue;
      deduped.push(query);
      if (deduped.length >= cfg.followUps) break;
    }
    if (!deduped.length) {
      stopReason = "no-queries";
      break;
    }
    round += 1;
    let fresh = 0;
    for (const query of deduped) {
      tried.add(query.toLowerCase());
      const need = satisfaction.unmet.find(
        (open) =>
          open.question.toLowerCase() === query.toLowerCase() ||
          query.toLowerCase().includes(open.question.toLowerCase().slice(0, 40)),
      );
      const q = { query, purpose: "Close a named gap in the declared research needs" };
      questions.push(q);
      fresh += await researchOne(q, -1, round, need?.id);
    }
    if (!fresh) {
      stopReason = "no-progress";
      break;
    }
    fetchedUrls = [...new Set(usable().flatMap((entry) => entry.result.fetchedUrls))];
    synthesis = await synthesize({
      provider: opts.provider,
      question,
      effort: opts.effort,
      briefs: usable(),
      fetchedUrls,
      signal: opts.signal,
    });
    satisfaction = score();
    stopReason = satisfaction.sufficient ? "satisfied" : round >= maxRounds ? "round-cap" : "unmet-needs";
  }
  if (!satisfaction.sufficient && stopReason === "satisfied") stopReason = "unmet-needs";
  satisfaction = { ...satisfaction, stopReason };

  const briefPagesRead = usable().reduce((sum, entry) => sum + entry.result.pagesFetched, 0);
  // DISTINCT sources, not brief-reads: a follow-up round that re-fetches a URL it already had adds no
  // evidence, and counting it twice would let a "further round" look like progress it never made.
  const pagesFetched = fetchedUrls.length;
  const fetchGaps = briefs.flatMap((entry) => entry.result.gaps);
  const report = renderReport({
    question,
    effort: opts.effort,
    questions,
    synthesis,
    fetchedUrls,
    pagesFetched,
    fetchGaps,
    satisfaction,
  });
  return {
    ok: true,
    report,
    answer: synthesis.answer,
    questions,
    claims: synthesis.claims,
    contradictions: synthesis.contradictions,
    gaps: [...new Set([...synthesis.gaps, ...fetchGaps])],
    nextQueries: synthesis.nextQueries,
    // A run is sufficient only when the claims survived the audit AND its own declared needs were
    // closed by independent evidence. The old test was `synthesis.sufficient` alone — one weak page
    // with one claim passed it.
    sufficient: synthesis.sufficient && satisfaction.sufficient,
    pagesFetched,
    fetchedUrls,
    needs: satisfaction.needs,
    satisfaction: { ...satisfaction, briefPagesRead },
    rounds: round,
  };
}

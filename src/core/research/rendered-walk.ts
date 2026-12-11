// Model-directed rendered-site research.
// Deterministic code exposes only observed GET targets and enforces bounds;
// the model decides which page/section best closes the research goal.

import * as fs from "fs";
import * as path from "path";
import { asBool, parseJsonObject } from "../agent/brain-judgment";
import type { ModelDose } from "../memory/field";
import { normalizeReasoningConfig } from "../kernel/contracts";
import type { ChatImageAttachment, ChatMessage, Provider } from "../providers/types";
import {
  agentCallTimeoutMs,
  agentCompletionMaxTokens,
  type ReasoningEffort,
} from "../providers/reasoning";
import type { ToolContext } from "../tools/registry";

type BrowsePageFn = NonNullable<ToolContext["browsePage"]>;
type BrowseResult = Awaited<ReturnType<BrowsePageFn>>;

export interface RenderedWalkFinding {
  claim: string;
  evidenceUrl: string;
  sourceRole: string;
  visual: boolean;
  auditVerdict?: "supported" | "insufficient";
  auditRationale?: string;
}

export interface RenderedWalkResult {
  ok: boolean;
  report: string;
  pages: Array<{
    url: string;
    title: string;
    outline: string;
    actions: BrowseResult["actions"];
    shots: BrowseResult["shots"];
    experience?: string;
    designProbe?: string;
    assisted?: string;
  }>;
  findings: RenderedWalkFinding[];
  gaps: string[];
  sufficient: boolean;
  error?: string;
}

const NAVIGATOR_SYSTEM = [
  "You are a rendered-site research navigator.",
  "Return ONLY JSON with:",
  "findings:[{claim:string,sourceRole:string,visual:boolean}]",
  "nextActionIndex:number (-1 means stop; otherwise ZERO-BASED index into OBSERVED ACTIONS)",
  "enough:boolean, rationale:string, remainingGap:string",
  "Use the screenshot when supplied and rendered text/action map together.",
  "MEASURED SCROLL/MOTION EXPERIENCE, when supplied, is the evidence for scroll behavior, animation and changes between sections; do not infer motion from a single frame.",
  "Choose only an observed GET href or a safe read-only disclosure/consent-dismiss control that closes the research goal; never invent a URL or control.",
  "If a screenshot is blocked by an observed safe control such as Reject all, Close, Dismiss, Show more, or Expand, choose that control before making visual claims.",
  "Prefer evidence-bearing detail/section pages over login, account, submit, purchase, or generic navigation.",
  "A gallery/search page is candidate discovery, not proof of a candidate's score, palette, details, or behavior.",
  "Mark visual=true only for a claim directly visible in the supplied screenshot.",
].join("\n");

const AUDITOR_SYSTEM = [
  "You are a fresh adversarial rendered-research auditor.",
  "Return ONLY JSON with audits:[{index:number,verdict:supported|insufficient,rationale:string}], sufficient:boolean, gaps:string[].",
  "Judge each exact finding against the rendered page text/outline and supplied screenshots.",
  "Set sufficient=true only when the exact RESEARCH GOAL is fully answered, not merely when the listed findings are individually supported.",
  "If the goal names multiple dimensions (for example candidate selection, detail evidence, score, elements, palette, or composition), every named dimension needs direct evidence.",
  "Discovery/search evidence proves candidates exist; it never substitutes for candidate-detail evidence.",
  "Every screenshot attachment is page-numbered. A visual finding must be visible in a screenshot whose PAGE URL exactly matches that finding's Evidence URL.",
  "Motion, scroll-linked changes and animation claims need the measured EXPERIENCE probe for that exact page; a static frame does not prove them.",
  "A modal or overlay that obscures the claimed composition makes that visual finding insufficient until a later unobscured screenshot exists.",
  "A URL or action label alone is not entailment. Screenshot-only findings require visible pixel evidence.",
  "Downgrade overgeneralized style rules, hidden content assumptions, and claims copied from unrelated candidates.",
].join("\n");

function clean(value: unknown, cap: number): string {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, cap);
}

function stringList(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => clean(item, 500)).filter(Boolean).slice(0, max);
}

function effortConfig(effort: ModelDose): {
  steps: number;
  reasoningEffort: ReasoningEffort;
  textChars: number;
  shotCap: number;
} {
  if (effort === "compact") {
    return { steps: 2, reasoningEffort: "low", textChars: 5_000, shotCap: 1 };
  }
  if (effort === "detailed") {
    return { steps: 6, reasoningEffort: "high", textChars: 12_000, shotCap: 4 };
  }
  return { steps: 4, reasoningEffort: "medium", textChars: 8_000, shotCap: 2 };
}

function canonicalUrl(value: string): string {
  try {
    const url = new URL(value);
    url.hash = url.hash || "";
    return url.href;
  } catch {
    return value;
  }
}

function forbiddenResearchTarget(label: string, url: string): boolean {
  return /\b(login|log in|sign up|register|submit|checkout|purchase|buy|cart|account|delete|logout)\b/i.test(
    `${label} ${url}`,
  );
}

function safeReadOnlyControl(label: string): boolean {
  return /^(reject all|reject optional|decline|refuse|dismiss|close|continue without accepting|necessary only|essential only|show more|load more|expand|see more)$/i.test(
    clean(label, 140),
  );
}

function consentDismissControl(label: string): boolean {
  return /^(reject all|reject optional|decline|refuse|continue without accepting|necessary only|essential only)$/i.test(
    clean(label, 140),
  );
}

function goalNeedsUnobscuredPixels(goal: string): boolean {
  return /\b(visual|composition|palette|colou?r|layout|screenshot|pixels?|appearance|look|style)\b/i.test(
    goal,
  );
}

function shotAttachments(
  page: BrowseResult,
  cap: number,
  namePrefix = "page",
): ChatImageAttachment[] {
  const shots = (page.shots || []).filter((shot) => shot && fs.existsSync(String(shot.path || "")));
  // The primary hero first, then measured scroll stages (top/middle/bottom) so a
  // vision model sees that the page is not one frozen frame.
  const primary = shots.filter((shot) => !String(shot.viewport || "").startsWith("experience-"));
  const stages = shots.filter((shot) => String(shot.viewport || "").startsWith("experience-"));
  return [...primary, ...stages]
    .slice(0, cap)
    .map((shot) => ({
      mime: "image/png",
      data: fs.readFileSync(String(shot.path)).toString("base64"),
      name: `${namePrefix}-${path.basename(String(shot.path))}`,
    }));
}

function pagePacket(page: BrowseResult, goal: string, textChars: number): string {
  const actions = (page.actions || []).slice(0, 90).map((action, index) =>
    `${index}. [${action.kind}] ${JSON.stringify(action.label)}${action.href ? ` -> ${action.href}` : " (no GET target)"}`
  );
  return [
    `RESEARCH GOAL:\n${goal}`,
    `CURRENT RENDERED PAGE: ${page.title || "(untitled)"}\n${page.finalUrl}`,
    `CONTROL RESULT: ${page.controlHit === true ? "requested safe control activated" : page.controlHit === false ? "requested control was not found" : "none requested"}`,
    `OUTLINE:\n${String(page.outline || "(none)").slice(0, 4_000)}`,
    `READABLE TEXT:\n${String(page.text || "(none)").slice(0, textChars)}`,
    ...(String(page.experience || "").trim()
      ? [`MEASURED SCROLL/MOTION EXPERIENCE:\n${String(page.experience).slice(0, 5_000)}`]
      : []),
    ...(String(page.designProbe || "").trim()
      ? [`MEASURED DESIGN VALUES:\n${String(page.designProbe).slice(0, 3_000)}`]
      : []),
    ...(String(page.assisted || "").trim()
      ? [`USER-ASSISTED ELEMENTS FOR THIS URL:\n${String(page.assisted).slice(0, 5_000)}`]
      : []),
    `OBSERVED ACTIONS (zero-based):\n${actions.length ? actions.join("\n") : "(none)"}`,
  ].join("\n\n");
}

function parseNavigatorDecision(text: string): {
  findings: Array<{ claim: string; sourceRole: string; visual: boolean }>;
  nextActionIndex: number;
  enough: boolean;
  rationale: string;
  remainingGap: string;
} | null {
  const parsed = parseJsonObject(text);
  if (!parsed) return null;
  const findings = Array.isArray(parsed.findings)
    ? parsed.findings.slice(0, 8).map((item) => {
        const row = item && typeof item === "object"
          ? item as Record<string, unknown>
          : {};
        return {
          claim: clean(row.claim, 700),
          sourceRole: clean(row.sourceRole, 180) || "rendered page evidence",
          visual: asBool(row.visual),
        };
      }).filter((item) => item.claim)
    : [];
  return {
    findings,
    nextActionIndex: Number.isFinite(Number(parsed.nextActionIndex))
      ? Math.floor(Number(parsed.nextActionIndex))
      : -1,
    enough: asBool(parsed.enough),
    rationale: clean(parsed.rationale, 800),
    remainingGap: clean(parsed.remainingGap, 500),
  };
}

async function decideNext(opts: {
  provider: Provider;
  goal: string;
  page: BrowseResult;
  effort: ModelDose;
  signal?: AbortSignal;
}): Promise<{
  findings: Array<{ claim: string; sourceRole: string; visual: boolean }>;
  nextActionIndex: number;
  enough: boolean;
  rationale: string;
  remainingGap: string;
} | null> {
  const cfg = effortConfig(opts.effort);
  const packet = pagePacket(opts.page, opts.goal, cfg.textChars);
  let malformed = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const messages: ChatMessage[] = [
      {
        role: "system",
        content: attempt === 0
          ? NAVIGATOR_SYSTEM
          : [
              NAVIGATOR_SYSTEM,
              "REPAIR TURN: the previous answer was malformed. Emit one complete JSON object and no prose.",
              "Preserve evidence judgment, but correct only structure/types and select only an observed index.",
            ].join("\n"),
      },
      {
        role: "user",
        content: attempt === 0
          ? packet
          : `${packet}\n\nMALFORMED NAVIGATOR OUTPUT TO REPAIR:\n${malformed.slice(0, 4_000) || "(provider call failed before usable text)"}`,
        ...(attempt === 0 && opts.provider.capabilities().vision
          ? { attachments: shotAttachments(opts.page, 2) }
          : {}),
      },
    ];
    try {
      const reasoning = normalizeReasoningConfig(undefined, { thinking: true, reasoningEffort: cfg.reasoningEffort });
      const result = await opts.provider.chat(messages, [], {
        signal: opts.signal,
        reasoning,
        maxTokens: Math.max(
          2_000,
          agentCompletionMaxTokens({
            thinking: true,
            effort: cfg.reasoningEffort,
            provider: opts.provider.name,
          }),
        ),
        timeoutMs: agentCallTimeoutMs({
          thinking: true,
          effort: cfg.reasoningEffort,
          provider: opts.provider.name,
        }),
      });
      malformed = result.text;
      const parsed = parseNavigatorDecision(result.text);
      if (parsed) return parsed;
    } catch {
      malformed = "";
    }
  }
  return null;
}

async function auditFindings(opts: {
  provider: Provider;
  goal: string;
  pages: BrowseResult[];
  findings: RenderedWalkFinding[];
  effort: ModelDose;
  signal?: AbortSignal;
}): Promise<{ sufficient: boolean; gaps: string[] }> {
  if (!opts.findings.length) {
    return { sufficient: false, gaps: ["Rendered walk produced no auditable findings."] };
  }
  const cfg = effortConfig(opts.effort);
  const evidence = opts.pages.map((page, index) => [
    `PAGE ${index + 1}: ${page.title || "(untitled)"} · ${page.finalUrl}`,
    `PAGE ${index + 1} SCREENSHOTS: ${(page.shots || []).slice(0, 1).map((shot) =>
      `page-${index + 1}-${path.basename(String(shot.path || "wide.png"))}`
    ).join(", ") || "(none)"}`,
    `PAGE ${index + 1} OBSERVED ACTIONS:\n${(page.actions || []).slice(0, 30).map((action) =>
      `[${action.kind}] ${action.label}${action.href ? ` -> ${action.href}` : ""}`
    ).join("\n") || "(none)"}`,
    String(page.outline || "").slice(0, 2_000),
    String(page.text || "").slice(0, cfg.textChars),
    ...(String(page.experience || "").trim()
      ? [`PAGE ${index + 1} EXPERIENCE:\n${String(page.experience).slice(0, 3_500)}`]
      : []),
    ...(String(page.assisted || "").trim()
      ? [`PAGE ${index + 1} USER-ASSISTED ELEMENTS:\n${String(page.assisted).slice(0, 3_500)}`]
      : []),
  ].join("\n")).join("\n\n");
  const findingText = opts.findings.map((finding, index) =>
    `${index}. ${finding.claim}\nEvidence URL: ${finding.evidenceUrl}\nVisual: ${finding.visual}`
  ).join("\n\n");
  const attachments = opts.provider.capabilities().vision
    ? opts.pages.flatMap((page, index) => shotAttachments(page, 1, `page-${index + 1}`)).slice(0, cfg.shotCap)
    : [];
  try {
    const reasoning = normalizeReasoningConfig(undefined, { thinking: true, reasoningEffort: cfg.reasoningEffort });
    const result = await opts.provider.chat(
      [
        { role: "system", content: AUDITOR_SYSTEM },
        {
          role: "user",
          content: `GOAL:\n${opts.goal}\n\nFINDINGS:\n${findingText}\n\nRENDERED EVIDENCE:\n${evidence}`,
          ...(attachments.length ? { attachments } : {}),
        },
      ],
      [],
      {
        signal: opts.signal,
        reasoning,
        maxTokens: Math.max(
          2_000,
          agentCompletionMaxTokens({
            thinking: true,
            effort: cfg.reasoningEffort,
            provider: opts.provider.name,
          }),
        ),
        timeoutMs: agentCallTimeoutMs({
          thinking: true,
          effort: cfg.reasoningEffort,
          provider: opts.provider.name,
        }),
      },
    );
    const parsed = parseJsonObject(result.text);
    if (!parsed || !Array.isArray(parsed.audits)) {
      return { sufficient: false, gaps: ["Fresh rendered-evidence audit was malformed."] };
    }
    const seen = new Set<number>();
    for (const item of parsed.audits) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const index = Math.floor(Number(row.index));
      if (index < 0 || index >= opts.findings.length) continue;
      const verdict = String(row.verdict || "").toLowerCase() === "supported"
        ? "supported"
        : "insufficient";
      opts.findings[index].auditVerdict = verdict;
      opts.findings[index].auditRationale = clean(row.rationale, 700);
      seen.add(index);
    }
    const omitted = opts.findings
      .map((_finding, index) => index)
      .filter((index) => !seen.has(index));
    for (const index of omitted) {
      opts.findings[index].auditVerdict = "insufficient";
      opts.findings[index].auditRationale = "Fresh audit omitted this finding.";
    }
    for (const finding of opts.findings) {
      if (!finding.visual) continue;
      const hasExactPageShot = opts.pages.some(
        (page) => page.finalUrl === finding.evidenceUrl &&
          (page.shots || []).some((shot) => {
            const shotPath = String(shot?.path || "");
            return shotPath && fs.existsSync(shotPath);
          }),
      );
      if (!hasExactPageShot) {
        finding.auditVerdict = "insufficient";
        finding.auditRationale =
          "Visual finding has no screenshot from the exact evidence URL.";
      }
    }
    const gaps = stringList(parsed.gaps, 10);
    const allSupported = opts.findings.every(
      (finding) => finding.auditVerdict === "supported",
    );
    return {
      sufficient: asBool(parsed.sufficient) && allSupported,
      gaps: [
        ...gaps,
        ...opts.findings
          .filter((finding) => finding.auditVerdict !== "supported")
          .map((finding) => finding.auditRationale || `Unsupported: ${finding.claim}`),
      ],
    };
  } catch {
    return { sufficient: false, gaps: ["Fresh rendered-evidence audit was unavailable."] };
  }
}

export async function runRenderedResearchWalk(opts: {
  goal: string;
  startUrl: string;
  effort: ModelDose;
  provider: Provider;
  browsePage: BrowsePageFn;
  outDir: string;
  allowExternal?: boolean;
  /** Optional gated host set; every followed target must remain inside it. */
  allowedHosts?: string[];
  maxSteps?: number;
  signal?: AbortSignal;
  /** Visible user-assisted element inspect on each rendered page. */
  assisted?: boolean;
  assistedTimeoutMs?: number;
}): Promise<RenderedWalkResult> {
  const goal = clean(opts.goal, 2_000);
  if (!goal) {
    return { ok: false, report: "", pages: [], findings: [], gaps: [], sufficient: false, error: "goal is empty" };
  }
  let start: URL;
  try {
    start = new URL(opts.startUrl);
  } catch {
    return { ok: false, report: "", pages: [], findings: [], gaps: [], sufficient: false, error: "startUrl is invalid" };
  }
  if (!/^https?:$/.test(start.protocol)) {
    return { ok: false, report: "", pages: [], findings: [], gaps: [], sufficient: false, error: "startUrl must be http(s)" };
  }

  const cfg = effortConfig(opts.effort);
  /**
   * AN EXPLICIT `maxSteps` IS THE CALLER'S DECISION; EFFORT ONLY SUPPLIES THE DEFAULT.
   *
   * This read `Math.min(cfg.steps, opts.maxSteps ?? cfg.steps)`, so effort was a CEILING and the
   * caller could never ask for more than compact/standard/detailed allowed (2/4/6). MEASURED: the
   * `research_walk` tool boundary had already been widened to accept 1–12 steps, and this line
   * silently clamped a request for 12 back down to 4 — the tool promised depth it could not deliver,
   * which is the same "the number contradicts the tool" shape as the old page cap. The owner's
   * requirement was explicit: *"we dont limit ourselfs to only a few pages if they dont yield any good
   * results"*.
   *
   * Effort still sets the default when the caller says nothing, so no existing call changes behaviour.
   */
  const maxSteps = Math.max(
    1,
    Math.floor(Number(opts.maxSteps) > 0 ? Number(opts.maxSteps) : cfg.steps),
  );
  const pagesRaw: BrowseResult[] = [];
  const findings: RenderedWalkFinding[] = [];
  const gaps: string[] = [];
  const visited = new Set<string>();
  let currentUrl = start.href;
  let lastRemainingGap = "";
  let navigatorSatisfied = false;
  let pendingControlLabel = "";
  let acceptedAudit: { sufficient: boolean; gaps: string[] } | null = null;

  for (let step = 0; step < maxSteps; step += 1) {
    if (opts.signal?.aborted) break;
    const canonical = canonicalUrl(currentUrl);
    const requestedControl = pendingControlLabel;
    const visitKey = `${canonical}|control:${requestedControl.toLowerCase()}`;
    if (visited.has(visitKey)) {
      gaps.push(`Stopped a rendered navigation cycle at ${currentUrl}`);
      break;
    }
    visited.add(visitKey);
    pendingControlLabel = "";
    const page = await opts.browsePage({
      url: currentUrl,
      outDir: path.join(opts.outDir, `step-${step + 1}`),
      viewports: ["wide"],
      captureShots: opts.provider.capabilities().vision || opts.assisted === true,
      ...(opts.assisted
        ? { assisted: true, ...(opts.assistedTimeoutMs ? { assistedTimeoutMs: opts.assistedTimeoutMs } : {}) }
        : {}),
      ...(requestedControl ? { controlLabel: requestedControl } : {}),
    });
    if (requestedControl && page.controlHit === false) {
      gaps.push(`Observed safe control was not found after reload: ${requestedControl}`);
      break;
    }
    let renderedUrl: URL;
    try {
      renderedUrl = new URL(page.finalUrl);
    } catch {
      gaps.push(`Rendered page returned an invalid final URL: ${page.finalUrl}`);
      break;
    }
    if (!/^https?:$/.test(renderedUrl.protocol)) {
      gaps.push(`Rendered page left HTTP(S): ${page.finalUrl}`);
      break;
    }
    if (!opts.allowExternal && renderedUrl.origin !== start.origin) {
      gaps.push(
        `Stopped after ${currentUrl} redirected outside the starting origin to ${page.finalUrl}.`,
      );
      break;
    }
    if (
      opts.allowedHosts?.length &&
      !opts.allowedHosts.map((host) => host.toLowerCase()).includes(renderedUrl.hostname.toLowerCase())
    ) {
      gaps.push(`Rendered redirect host ${renderedUrl.hostname} is outside the approved research host set.`);
      break;
    }
    pagesRaw.push(page);
    const decision = await decideNext({
      provider: opts.provider,
      goal,
      page,
      effort: opts.effort,
      signal: opts.signal,
    });
    if (!decision) {
      gaps.push(`Navigator model returned no valid decision for ${page.finalUrl}`);
      break;
    }
    for (const finding of decision.findings) {
      findings.push({ ...finding, evidenceUrl: page.finalUrl });
    }
    let decisionForAction = decision;
    if (decision.enough) {
      const provisionalAudit = await auditFindings({
        provider: opts.provider,
        goal,
        pages: pagesRaw,
        findings,
        effort: opts.effort,
        signal: opts.signal,
      });
      if (provisionalAudit.sufficient) {
        acceptedAudit = provisionalAudit;
        navigatorSatisfied = true;
        lastRemainingGap = "";
        break;
      }
      const recoveryGoal = [
        goal,
        "FRESH AUDIT REJECTED THE PROVISIONAL CLOSURE.",
        "Choose one observed action that directly closes these gaps; do not return enough=true yet:",
        ...provisionalAudit.gaps.slice(0, 8).map((gap) => `- ${gap}`),
      ].join("\n");
      const recoveryDecision = await decideNext({
        provider: opts.provider,
        goal: recoveryGoal,
        page,
        effort: opts.effort,
        signal: opts.signal,
      });
      if (!recoveryDecision || recoveryDecision.enough) {
        gaps.push(...provisionalAudit.gaps);
        lastRemainingGap =
          recoveryDecision?.remainingGap ||
          "Fresh audit rejected closure and the navigator found no bounded corrective action.";
        break;
      }
      decisionForAction = recoveryDecision;
      lastRemainingGap =
        recoveryDecision.remainingGap || provisionalAudit.gaps[0] || "Fresh audit gaps remain.";
    } else {
      lastRemainingGap = decision.remainingGap;
    }
    const actions = page.actions || [];
    const consentIndex = actions.findIndex(
      (candidate) => candidate.kind === "control" && consentDismissControl(candidate.label),
    );
    const mustClearConsentOverlay =
      requestedControl.length === 0 &&
      page.controlHit !== true &&
      consentIndex >= 0 &&
      goalNeedsUnobscuredPixels(goal);
    const action = mustClearConsentOverlay
      ? actions[consentIndex]
      : actions[decisionForAction.nextActionIndex];
    if (action?.kind === "control" && !action.href) {
      if (!safeReadOnlyControl(action.label)) {
        gaps.push(`Refused unsafe rendered control: ${action.label}`);
        break;
      }
      pendingControlLabel = action.label;
      currentUrl = page.finalUrl;
      continue;
    }
    if (!action?.href) {
      gaps.push(
        decisionForAction.rationale ||
          "Navigator found no observed GET action capable of closing the remaining gap.",
      );
      break;
    }
    let next: URL;
    try {
      next = new URL(action.href, page.finalUrl);
    } catch {
      gaps.push(`Observed action had an invalid URL: ${action.href}`);
      break;
    }
    if (!/^https?:$/.test(next.protocol) || forbiddenResearchTarget(action.label, next.href)) {
      gaps.push(`Refused non-research/navigation action: ${action.label}`);
      break;
    }
    if (!opts.allowExternal && next.origin !== start.origin) {
      gaps.push(
        `Observed external candidate ${next.href} was not followed because allowExternal=false. ` +
          "Use it as a new explicit seed if source diversity is needed.",
      );
      break;
    }
    if (
      opts.allowedHosts?.length &&
      !opts.allowedHosts.map((host) => host.toLowerCase()).includes(next.hostname.toLowerCase())
    ) {
      gaps.push(`Observed target host ${next.hostname} is outside the approved research host set.`);
      break;
    }
    currentUrl = next.href;
  }

  if (!navigatorSatisfied && lastRemainingGap) gaps.push(lastRemainingGap);

  const audit = acceptedAudit ?? await auditFindings({
    provider: opts.provider,
    goal,
    pages: pagesRaw,
    findings,
    effort: opts.effort,
    signal: opts.signal,
  });
  gaps.push(...audit.gaps);
  if (!navigatorSatisfied && !lastRemainingGap) {
    gaps.push("Rendered navigator did not establish that the research goal was closed.");
  }
  const uniqueGaps = [...new Set(gaps)];
  const finalSufficient = audit.sufficient && navigatorSatisfied && uniqueGaps.length === 0;
  const pages = pagesRaw.map((page) => ({
    url: page.finalUrl,
    title: page.title,
    outline: String(page.outline || ""),
    actions: page.actions || [],
    shots: page.shots || [],
    experience: String(page.experience || "").trim() || undefined,
    designProbe: String(page.designProbe || "").trim() || undefined,
    assisted: String(page.assisted || "").trim() || undefined,
  }));
  const report = [
    "# RENDERED RESEARCH WALK",
    `Goal: ${goal}`,
    `Effort: ${opts.effort} · Pages rendered: ${pages.length} · Goal closure: ${finalSufficient ? "sufficient" : "insufficient"}`,
    "",
    "## Pages and navigation evidence",
    ...pages.map((page, index) =>
      `${index + 1}. ${page.title || "(untitled)"}\n   ${page.url}\n   Observed actions: ${page.actions?.length || 0} · Screenshots: ${page.shots.length}`
    ),
    "",
    "## Audited findings",
    ...(findings.length
      ? findings.map((finding, index) => [
          `${index + 1}. ${finding.auditVerdict === "supported" ? "SUPPORTED" : "INSUFFICIENT"} · ${finding.claim}`,
          `   Source role: ${finding.sourceRole} · Visual: ${finding.visual ? "yes" : "no"}`,
          `   Evidence: ${finding.evidenceUrl}`,
          `   Audit: ${finding.auditRationale || "(none)"}`,
        ].join("\n"))
      : ["- (no findings survived)"]),
    "",
    "## Remaining gaps",
    ...(uniqueGaps.length ? uniqueGaps.map((gap) => `- ${gap}`) : ["- (none)"]),
    "",
    "Rendered screenshots and site metadata are research evidence, not universal design rules. Preserve candidate/source identity and avoid wholesale cloning.",
  ].join("\n");
  return {
    ok: pages.length > 0,
    report,
    pages,
    findings,
    gaps: uniqueGaps,
    sufficient: finalSufficient,
  };
}

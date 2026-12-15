// Legacy evidence collectors and migration helpers. The TaskContract and its
// semantic auditor own completion for current runs. Nothing in this module may
// impose a task-domain recipe or override criterion-linked evidence; retained
// heuristics exist only for explicitly legacy records while they remain readable.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import {
  taskExplicitlyRequestsReadOnlyAnalysis,
  taskReportsOutcomeMismatch,
} from "./task-authority";
import {
  assessmentAddressesAttachmentFidelity,
  CLONE_RECREATE_REQUIRED_MESSAGE,
  CLONE_SCREENSHOT_HERO_REJECT_MESSAGE,
  FIDELITY_ASSESSMENT_MESSAGE,
  htmlHasCloneRecreationSignal,
  htmlHasStrongLocalImageRef,
  htmlHasWeakLocalImageRef,
  htmlIsCloneScreenshotHeroCheat,
  listedAttachmentTagsInHtml,
  WEAK_SUBJECT_REJECT_MESSAGE,
} from "./attachment-compose-intent";
import { isIngestAsk } from "./ingest-intent";
import {
  assessDesignLanguageFidelity,
  type DesignLanguageRecord,
} from "../research/design-language";
import {
  analyzeHtmlFingerprint,
  compareFingerprints,
  fingerprintFromEvidence,
  renderReskinRefusal,
  RESKIN_SIMILARITY_THRESHOLD,
  type FingerprintComparison,
} from "../research/design-fingerprint";
import { registrableDomain } from "../research/satisfaction";

/**
 * RESEARCH GATE ENFORCEMENT — OFF after the 2026-09-29 hindrance report.
 *
 * The class-aware depth rules (one non-primary source; listings only) and the open-need refusal were
 * added to stop a run presenting a weak first source as research. Measured effect on real runs: a design
 * ask that legitimately reads a handful of secondary sources was refused at finish, twice, then ended
 * blocked — a stricter harness that produced worse work. The measurements, the satisfaction bar, the
 * receipts and the plan are all still there; only the BLOCKING is off, because a gate that costs the
 * delivery is not honesty, it is friction. Turn this back on deliberately, per rule, once a run has been
 * measured where the refusal improved the outcome.
 */
const RESEARCH_GATE_ENFORCES = false;
import {
  HOST_VERIFICATION_UNVERIFIED_MARKER,
  type HostVerificationResult,
} from "./host-verification";

export interface DeliveryEvidence {
  /** Optional bounded evidence from the current revision, assembled only for the reviewer. */
  reviewContext?: import("./review-evidence").ReviewContext;
  /** Relative baseline paths successfully read this run. */
  baselineReads: string[];
  /** Project paths written/edited that look like UI surfaces. */
  uiWrites: string[];
  /**
   * True when at least one deep craft baseline_read happened AFTER a UI write
   * this run — post-delivery quality review against the benchmark (not pre-write cloning).
   */
  reviewedAfterWrite: boolean;
  /** True when ## EXPECTATIONS was in the compiled manifest. */
  expectationsServed: boolean;
  /** True when ## STANDARD was in the compiled manifest. */
  standardServed: boolean;
  /**
   * Last finish denial was process/honesty (assessment, research, or baseline
   * review), not craft. Post-deny nudges must demand that step — not another
   * full redesign.
   */
  lastFinishDenyProcedural?: boolean;
  /**
   * LangChain-style thrash fingerprint (near-identical | redesign-thrash | …).
   * Same class warn@3 / hard-stop@5 ends doom loops.
   */
  finishDenyFingerprint?: string;
  /** How many consecutive finish denials shared finishDenyFingerprint. */
  finishDenyFingerprintStreak?: number;
  /** True after warn@3 — next identical thrash deny may hard-stop. */
  finishDenyWarned?: boolean;
  /**
   * Open UI / impress-style ask without a configured baseline.
   * Craft floor alone is not enough — finish must refuse.
   */
  openUiWithoutBaseline?: boolean;
  /**
   * User is asking to revise / improve / fix a delivery that already exists.
   * Prior finish theater must not count — require a real structural rewrite.
   */
  revisionAsk?: boolean;
  /** A wholesale replacement was paused until the model recorded a keep/change inventory. */
  changeInventoryRequested?: boolean;
  /** A todo/plan produced after that pause; semantic adequacy is judged at finish. */
  changeInventoryDone?: boolean;
  /** The model-authored inventory/plan shown to the parity judge. */
  changeInventoryText?: string;
  /** At least one pre-existing UI file was replaced wholesale this run. */
  wholesaleUiReplacement?: boolean;
  /** Existing UI paths replaced wholesale (for before/after parity judgment). */
  replacedUiPaths?: string[];
  /**
   * On-disk content of UI paths BEFORE the first write/edit this run.
   * Used to reject near-identical "improvements" that leave the page looking the same.
   */
  uiBefore?: Map<string, string>;
  /** Existing rendered page must be compared with the final render. */
  visualComparisonRequired?: boolean;
  /** HTML entry captured immediately before the first UI mutation. */
  visualComparisonPath?: string;
  /** Pre-edit PNGs paired with the final verify_ui PNGs for model judgment. */
  uiBeforeShotPaths?: string[];
  /** Capture failure retained for an actionable, honest finish denial. */
  uiBeforeCaptureError?: string;
  /**
   * Attached image + showcase/compose ask — delivery must put subject pixels on screen.
   */
  attachmentComposeAsk?: boolean;
  /**
   * Clone/reproduce from attachments (and/or URL) — attachments are ground truth.
   */
  cloneFromReference?: boolean;
  /**
   * Staged workdir subject tags (clasp-attach-0, …) expected in a multi-attach clone.
   */
  stagedAttachmentTags?: string[];
  /**
   * User explicitly wants a fresh build (new file / not continued from existing dir files).
   * Reading + previewing an old index.html then finishing with noWorkspaceChange is lazy.
   */
  freshBuildAsk?: boolean;
  /**
   * Open-ended make/showcase/website/WebGL ask — always requires a real write this run.
   */
  openUiAsk?: boolean;
  /**
   * Distinctive style fingerprints extracted from baseline_read bodies this run
   * (fonts, hex tokens, craft class names). Used to reject lazy import-clones.
   */
  baselineFingerprints?: string[];
  /**
   * Product/brand identity tokens from baseline paths + sample titles/copy this run.
   * Used to reject deliveries that clone corpus product naming/content.
   */
  baselineContentIdentities?: string[];
  /**
   * External research tools used this run (web_search / research_brief / browse / fetch).
   * Eager stance + open UI / explicit research asks require at least one.
   */
  externalResearchDone?: boolean;
  /**
   * Task grounding for open UI: memory_read and/or research before first write.
   * Served compile-time capsules also count as grounded.
   */
  taskGroundingDone?: boolean;
  /**
   * 5c — AT LEAST ONE GROUNDING ARC COMPLETED, whether or not it returned anything.
   *
   * Distinct from `taskGroundingDone` on purpose, and that distinction is the whole of 5c. Every
   * existing flag records that grounding SUCCEEDED: `taskGroundingDone` needs a research tool or a
   * `memory_read` WITH HITS, `capsuleGroundingDone` needs served memory, `researchPeelGroundingDone`
   * needs a non-stub research peel. On a fresh project none of them can be true — the store is
   * empty, so an honest `memory_read` returns zero served capsules and marks nothing.
   *
   * MEASURED while building 5b: a `write_file` of an HTML artifact on a fresh-build ask is refused
   * with "write blocked until the ask is grounded … One grounding act is enough (memory OR
   * research)". The message's stated bar is one act, but the run cannot MEET it in the memory lane —
   * an empty store is not a hit — so the only route that clears the gate is research, and neither
   * `web_search` nor `research_brief` is on the default served lease (base, memory, skills,
   * artifact-inspection, workspace). The model must first `capability_open` the research capability,
   * spend that turn, and only then can it ground. That is cost the ask did not require.
   *
   * This flag records the COMPLETED ATTEMPT. "I asked the store and it had nothing for this ask" is
   * a grounding fact — it is the answer — and a run that has it should not be blocked from writing.
   * The gate still refuses a first write made with NO grounding at all; what changes is that an
   * empty answer counts as the one act the refusal message already asks for.
   */
  groundingArcCompleted?: boolean;
  /**
   * Grounding came from served MEMORY peel or memory_read with hits
   * (not merely a web_search). Satisfies eager open-UI without forced gallery search.
   */
  capsuleGroundingDone?: boolean;
  /**
   * Compile-time non-stub RESEARCH MEMORY peel (or useful research_query hit).
   * Satisfies eager open-UI research honesty without forced deep fetch.
   */
  researchPeelGroundingDone?: boolean;
  /**
   * Successful DEEP_EXTERNAL_RESEARCH_TOOLS this run (brief/browse/fetch).
   * web_search / research_query alone do not set this.
   */
  deepExternalResearchDone?: boolean;
  /** Successful claim/evidence deep_research loop this run. */
  deepResearchCompleted?: boolean;
  /** Number of completed deep_research calls, including insufficient follow-ups. */
  deepResearchAttempts?: number;
  /** The latest deep_research claim ledger closed its named gaps. */
  deepResearchSufficient?: boolean;
  /** A rendered research_walk completed transport/browser execution this run. */
  researchWalkCompleted?: boolean;
  /** Number of completed research_walk calls, including insufficient follow-ups. */
  researchWalkAttempts?: number;
  /** The latest research_walk closed every named rendered/visual evidence gap. */
  researchWalkSufficient?: boolean;
  /** Successful EXTERNAL_RESEARCH_TOOLS calls this run (open-UI thrash accounting). */
  openUiResearchCalls?: number;
  /** Research calls since the latest finish denial (capped at 1 for open UI). */
  openUiResearchCallsSinceDeny?: number;
  /**
   * Ordered external research tool names this run (for search→brief arc pairing).
   * web_search alone does not consume a thrash arc; search+brief counts as one.
   */
  openUiResearchTools?: string[];
  /** Tool names since the latest finish denial (same arc pairing). */
  openUiResearchToolsSinceDeny?: string[];
  /** research_brief returned page evidence this run (capsule honesty). */
  researchBriefUseful?: boolean;
  /** Max pages fetched by a successful research_brief this run. */
  researchBriefPagesFetched?: number;
  /** research_capsule_write succeeded at least once this run. */
  researchCapsuleWritten?: boolean;
  /**
   * External pages this run actually READ, by surface. A `listing` is a discovery surface (gallery,
   * index, round-up) and is never evidence about any one design; a `reference` is a page about one
   * thing. Recorded so "I only read an index" is a fact the finish gate can act on.
   *
   * `class` is the EVIDENCE class of the same read (research/satisfaction.ts): a listing is an
   * `aggregator`, and an aggregator can never close a research need — only point at the source that does.
   */
  researchSources?: Array<{
    url: string;
    kind: "listing" | "reference" | "unknown";
    class?: "primary" | "secondary" | "aggregator" | "unusable";
    chars?: number;
    domain?: string;
  }>;
  /**
   * The declared research needs of the latest deep_research, and which of them are still open. This is
   * the run-level record of "did the research the task needed actually happen", not just "was a
   * research tool called". Set by the loop from the tool's own satisfaction report.
   */
  researchNeeds?: {
    total: number;
    met: number;
    open: Array<{ id: string; question: string; missing: string[]; nextQueries: string[] }>;
    stopReason: string;
    rounds: number;
    sufficient: boolean;
  };
  /** How many times the run was told to close open research needs before finishing. */
  researchNeedsAttempts?: number;
  /**
   * How many times finish was refused because the run was shown specific candidate sites and
   * opened fewer than the breadth the ask invited (bounded deny; see research-breadth.ts).
   */
  researchBreadthAttempts?: number;
  /**
   * How many times finish was refused because the delivery did not name which observed source
   * informed which design decision (bounded deny; see agent/design-direction.ts).
   */
  directionAttempts?: number;
  /**
   * Structural fingerprint of the prior delivery when the ask is a NEW artifact: what the old
   * page is, so an avoid copy can be served and a reskin can be refused. Read-only host data.
   */
  priorDeliveryFingerprint?: unknown;
  /** Workspace path of that prior delivery (for the refusal text, never rewritten). */
  priorArtifactPath?: string;
  /** How many times finish was refused for reproducing the prior delivery's page architecture (bounded). */
  reskinAttempts?: number;
  /** Per-source measurements stay available to the render reviewer. */
  designLanguage?: DesignLanguageRecord;
  /** How many times the delivery was told to realise its design commitments (advisory now; kept for the receipt). */
  designLanguageAttempts?: number;
  /** The last design-language traceability finding (advisory — recorded, never a block). */
  designLanguageFidelity?: { ok: boolean; missing: string[]; matched: string[] };
  /** Candidate site URLs named by the listings this run read (bounded), for a named refusal. */
  discoveryCandidates?: string[];
  /** User explicitly forbade durable capsule/research-memory mutation. */
  knowledgeMutationForbidden?: boolean;
  /**
   * True when verify_ui succeeded after the latest UI write this run.
   * Cleared on subsequent UI write/edit.
   */
  verifyUiAfterLastWrite?: boolean;
  /**
   * verify_ui calls since the last UI write — caps screenshot theater loops.
   */
  verifyUiSinceLastWrite?: number;
  /**
   * Every verify_ui attempt this run (including mutate/thrash refusals).
   * Caps refuse→retry doom loops when shots never succeed.
   */
  verifyUiAttemptCount?: number;
  /** Last path passed to verify_ui (for duplicate-shot detection). */
  lastVerifyUiPath?: string;
  /**
   * Last verify_ui found ask content only in hidden/off-default views.
   * Cleared on UI write or a coverage-ok verify.
   */
  verifyCoverageGap?: boolean;
  /** Short coverage notes from the last verify_ui probe. */
  verifyCoverageNotes?: string[];
  /** Latest post-write verify_ui PNGs, supplied to vision-capable reasoning/judges. */
  verifyUiShotPaths?: string[];
  /**
   * Uncaught exceptions recorded by the latest verify_ui / inspect_artifact load.
   * Tool-recorded fact — not model prose. Finish denies while > 0 (unless blocked).
   */
  verifyUiUncaughtErrors?: number;
  /** Console warn/error count from the latest verify load. */
  verifyUiConsoleErrors?: number;
  /** Failed subresource loads from the latest verify load. */
  verifyUiFailedLoads?: number;
  /** Short verbatim runtime messages from the latest verify (for denial text). */
  verifyUiRuntimeMessages?: string[];
  /**
   * How many times finish was denied this run (corrective "not accepted yet").
   * Used to reject micro-tweak retries that ignore the denial.
   */
  finishDenyCount?: number;
  /** UI HTML snapshot at the last finish denial (path → body). */
  uiAtLastFinishDeny?: Map<string, string>;
  /** Short reason from the last finish denial. */
  lastFinishDenyReason?: string;
  /**
   * After a finish denial, agent must seek deeper help before finishing again
   * (re-read plan/evidence, research a technique gap, or baseline quality sample).
   * Cleared on denial; set by noteHelpAfterDeny.
   */
  helpAfterLastDeny?: boolean;
  /**
   * Step-scoped builds: verify_ui succeeded since the last accepted todo [x].
   * Required before marking the next step done.
   */
  verifySinceLastStepMark?: boolean;
  /**
   * Step-scoped builds: a UI write/edit landed since the last accepted [x].
   * Stops one-shot dumps from unlocking every step with verify-only theater.
   */
  writeSinceLastStepMark?: boolean;
  /** How many todo [x] marks were accepted under the step gate this run. */
  verifiedStepMarks?: number;
  /** Latest todo snapshot counts (for finish step gate). */
  todoDone?: number;
  todoTotal?: number;
  /**
   * Full write_file replacements of UI paths after the first finish denial.
   * Used to stop redesign thrash on delta revision asks.
   */
  postDenyFullRewrites?: number;
  /** Soft research stance for this run (from config / RUN override). */
  researchStance?: "auto" | "eager" | "deep" | "off";
  /** Fresh task-contract judgment; lets semantic reasoning override eager UI heuristics. */
  taskResearchNeed?: "required" | "optional" | "not_needed" | "unknown";
  /** User task text (for research-ask detection). */
  taskText?: string;
  /**
   * Explicit requirement phrases extracted from the task at run start
   * (quoted must-haves + "actual/real/live X" patterns). Requirement-fidelity
   * gate: a silent re-scope to simulation/placeholder must be disclosed.
   */
  requirementPhrases?: string[];
  /**
   * Plan markdown from the accepted plan_write this run (re-scope tell scan).
   */
  planMarkdown?: string;
}

/** User explicitly asked to research / look things up. */
/**
 * A shell command whose only effect is to print a sentence.
 *
 * MEASURED (`run_example_0fc308`, 2026-10-07): a "full redesign" run did its research by running
 * `echo "Researching impressive portfolio designs..."` — three times. Each returned exit 0, each was
 * recorded as `tool.succeeded`, and each counted as a NOVEL ACQUISITION, so the anti-thrash metronome
 * treated theatre as progress and the ledger read like work had happened. The run then designed from
 * a generic checklist and finished with `craft.verdict: pass:false` — "No evidence of research
 * grounding".
 *
 * Only shapes with genuinely no effect qualify: a bare echo/printf/rem/colon of literal text. Any
 * pipe, redirect, chain, substitution, environment read or file argument makes it a real command, so
 * `echo $PATH`, `echo x > f`, `echo a && rm b` and `echo x | clip` all stay ordinary.
 */
export function isNoEffectShellCommand(command: string): boolean {
  const raw = String(command || "").trim();
  if (!raw) return true;
  // A pipe, chain, redirect, backtick, substitution or shell metacharacter means real work.
  if (/[|&;><`$()]/.test(raw)) return false;
  const unwrapped = raw
    .replace(
      /^(?:cmd(?:\.exe)?(?:\s+\/[a-z]+)*\s+\/c\s+|powershell(?:\.exe)?(?:\s+-\w+)*\s+-c\s+)/i,
      "",
    )
    .trim();
  if (!/^(?:echo|printf|rem|write-output|write-host|:)\b/i.test(unwrapped)) return false;
  // Windows' `echo.` / `echo/` blank-line idiom has no text and no effect either.
  return true;
}

/** The correction served the moment a no-effect command is run, instead of at finish. */
export const NO_EFFECT_COMMAND_MESSAGE =
  "That command only printed a sentence: it observed nothing, changed nothing, and no evidence " +
  "changed hands. Printing a status is not doing the work. Either call the tool that actually " +
  "produces the thing (web_search / research_brief / browse_page to research, write_file / edit_file " +
  "to build), or say plainly that you have not done it. It does not count as progress and cannot be " +
  "used as evidence of research later.";

export function isExplicitResearchAsk(task: string): boolean {
  const t = String(task ?? "").toLowerCase();
  if (!t.trim()) return false;
  // Thin-only / memory-first budgets are not "please research" mandates.
  if (isThinOnlyResearchAsk(task)) return false;
  return (
    /\b(research|look\s*up|web\s*search|find\s+(sources?|references?|examples?)|study\s+how|search\s+the\s+web)\b/.test(
      t,
    ) ||
    /\b(eager|do\s+research|please\s+research)\b/.test(t) ||
    /\b(?:audit|verify|validate|fact[- ]?check|check)\b.{0,120}\b(?:cited|primary|external|online|upstream)\b.{0,60}\b(?:sources?|citations?|documentation|docs?|commits?|websites?)\b/.test(t) ||
    /\b(?:against|using)\b.{0,50}\b(?:cited|primary|external|online|upstream)\b.{0,50}\b(?:sources?|citations?|documentation|docs?|commits?)\b/.test(t)
  );
}

/**
 * User capped research: prefer served MEMORY / research peel; external only if thin.
 * Process honesty — do not force eager deep-read ritual against that budget.
 */
export function isThinOnlyResearchAsk(task: string): boolean {
  const t = String(task ?? "");
  if (!t.trim()) return false;
  if (
    /\bonly\s+(perform\s+|do\s+)?(external\s+)?research\s+if\b/i.test(t) ||
    /\bif\s+(the\s+)?context\s+is\s+too\s+thin\b/i.test(t) ||
    /\bunless\s+(the\s+)?context\s+is\s+(too\s+)?thin\b/i.test(t)
  ) {
    return true;
  }
  // "Use served memory … if available; only … research …"
  if (
    /\b(use|prefer)\s+served\s+(memory|research\s+memory)\b/i.test(t) &&
    /\bonly\b/i.test(t) &&
    /\bresearch\b/i.test(t)
  ) {
    return true;
  }
  return false;
}

/** Tools that count as real external research (not baseline raids). */
export const EXTERNAL_RESEARCH_TOOLS = new Set([
  "web_search",
  "research_brief",
  "deep_research",
  "research_walk",
  "browse_page",
  "fetch_url",
  "research_query",
]);

/**
 * Deep external read — closes an open-UI research arc and satisfies
 * explicit/eager research honesty. web_search (SERP) and research_query
 * (local hologram) do not count.
 */
export const DEEP_EXTERNAL_RESEARCH_TOOLS = new Set([
  "research_brief",
  "deep_research",
  "research_walk",
  "browse_page",
  "fetch_url",
]);

/** @deprecated alias — prefer DEEP_EXTERNAL_RESEARCH_TOOLS */
export const DEEP_RESEARCH_TOOLS = DEEP_EXTERNAL_RESEARCH_TOOLS;

/**
 * Count research arcs: web_search alone does not consume a slot;
 * web_search → deep tool (or deep alone) counts as one arc.
 */
export function countOpenUiResearchArcs(tools: string[] | undefined): number {
  const list = tools ?? [];
  let arcs = 0;
  let i = 0;
  while (i < list.length) {
    const t = list[i];
    if (t === "web_search") {
      if (i + 1 < list.length && DEEP_EXTERNAL_RESEARCH_TOOLS.has(list[i + 1])) {
        arcs += 1;
        i += 2;
        continue;
      }
      // Orphan search — leave brief slot open.
      i += 1;
      continue;
    }
    if (DEEP_EXTERNAL_RESEARCH_TOOLS.has(t)) {
      arcs += 1;
      i += 1;
      continue;
    }
    i += 1;
  }
  return arcs;
}

export function noteExternalResearch(ev: DeliveryEvidence, toolName: string): void {
  const name = String(toolName || "");
  if (EXTERNAL_RESEARCH_TOOLS.has(name)) {
    ev.externalResearchDone = true;
    ev.taskGroundingDone = true;
    if (DEEP_EXTERNAL_RESEARCH_TOOLS.has(name)) {
      ev.deepExternalResearchDone = true;
    }
    if (name === "deep_research") {
      ev.deepResearchCompleted = true;
      ev.deepResearchAttempts = (ev.deepResearchAttempts || 0) + 1;
    }
    if (name === "research_walk") {
      ev.researchWalkCompleted = true;
      ev.researchWalkAttempts = (ev.researchWalkAttempts || 0) + 1;
    }
    if (ev.openUiAsk) {
      ev.openUiResearchTools = [...(ev.openUiResearchTools ?? []), name];
      ev.openUiResearchCalls = countOpenUiResearchArcs(ev.openUiResearchTools);
      if (ev.finishDenyCount) {
        ev.openUiResearchToolsSinceDeny = [
          ...(ev.openUiResearchToolsSinceDeny ?? []),
          name,
        ];
        ev.openUiResearchCallsSinceDeny = countOpenUiResearchArcs(
          ev.openUiResearchToolsSinceDeny,
        );
      }
    }
  }
}

export function noteResearchBriefUseful(ev: DeliveryEvidence): void {
  ev.researchBriefUseful = true;
}

/**
 * Record what KIND of external page this run actually read.
 *
 * `listing` = a discovery surface (gallery/index/round-up) that points at other sites;
 * `reference` = a page about one thing, including a gallery's single-site case page.
 * MEASURED (`run_example_75b74c`): the run's whole look-reference step was the hit list of a search
 * whose first hit was a gallery index, and no candidate site was opened — nothing recorded the
 * difference, so nothing could refuse it at finish. Candidate URLs from a listing are kept so the
 * refusal can name what to open instead of only saying "research more".
 */
export function noteResearchSource(
  ev: DeliveryEvidence,
  source: {
    url: string;
    kind: "listing" | "reference" | "unknown";
    candidates?: string[];
    class?: "primary" | "secondary" | "aggregator" | "unusable";
    chars?: number;
    domain?: string;
  },
): void {
  const url = String(source.url || "").trim();
  if (!url) return;
  const known = ev.researchSources ?? [];
  const existing = known.find((entry) => entry.url === url);
  if (existing) {
    // A later, richer classification of the same URL wins (a browser read knows the link list; a URL-only
    // note does not), but a class is never downgraded to nothing.
    if (source.class) existing.class = source.class;
    if (typeof source.chars === "number") existing.chars = source.chars;
    if (source.domain) existing.domain = source.domain;
  } else {
    known.push({
      url,
      kind: source.kind,
      ...(source.class ? { class: source.class } : {}),
      ...(typeof source.chars === "number" ? { chars: source.chars } : {}),
      ...(source.domain ? { domain: source.domain } : {}),
    });
    ev.researchSources = known.slice(-24);
  }
  const candidates = (source.candidates ?? [])
    .map((candidate) => String(candidate || "").trim())
    .filter(Boolean);
  if (candidates.length) {
    const pool = ev.discoveryCandidates ?? [];
    for (const candidate of candidates) {
      if (!pool.includes(candidate)) pool.push(candidate);
    }
    ev.discoveryCandidates = pool.slice(-16);
  }
}

export function noteResearchCapsuleWritten(ev: DeliveryEvidence): void {
  ev.researchCapsuleWritten = true;
}

/** Literal CSS similarities can inform review but cannot establish intent or visual quality. */
export function assessDesignLanguageGate(
  ev: DeliveryEvidence,
  files: Record<string, string> | Map<string, string>,
): DeliveryGateResult {
  const record = ev.designLanguage;
  if (!record) return { ok: true };
  const fidelity = assessDesignLanguageFidelity({
    record,
    files: files instanceof Map ? Object.fromEntries(files) : files,
  });
  /**
   * ADVISORY, NOT A BLOCK. The first version refused the delivery when the committed values were absent —
   * and a build that deliberately keeps the project's OWN identity (which the commitment text allows) was
   * refused for it. A gate that punishes a legitimate choice makes the harness worse, not stricter: the
   * finding is recorded for the receipt and the summary, and the model is told, but the run is not stopped.
   */
  ev.designLanguageFidelity = {
    ok: fidelity.ok,
    missing: fidelity.missing,
    matched: fidelity.matched,
  };
  return { ok: true };
}

/**
 * The design-language finding, as one line for the finish receipt (and the model's own summary duty).
 * Returns null when there is nothing to say.
 */
export function designLanguageFinding(ev: DeliveryEvidence): string | null {
  const finding = ev.designLanguageFidelity;
  if (!finding || finding.ok) return null;
  return (
    "Design-language traceability (advisory, not a block): " +
    finding.missing.join("; ") +
    (finding.matched.length ? ` | present: ${finding.matched.join("; ")}` : "") +
    " — evaluate which observed relationships helped this brief and why the solution differs."
  );
}

// Check for prior structures and effects under different filenames while preserving intentional
// revisions.
export const RESKIN_GATE_REVERT_ENV = "CLASP_REVERT_RESKIN_GATE";
/** Two corrective refusals, then allow (bounded deny — the gap becomes a stated limitation). */
export const RESKIN_MAX_REFUSALS = 2;

export function assessReskinGate(
  ev: DeliveryEvidence,
  files: Map<string, string>,
): DeliveryGateResult {
  if (process.env[RESKIN_GATE_REVERT_ENV] === "1") return { ok: true, code: "reskin-reverted" };
  if (!ev.freshBuildAsk) return { ok: true };
  const prior = fingerprintFromEvidence(ev.priorDeliveryFingerprint);
  const priorPath = String(ev.priorArtifactPath || "").trim();
  if (!prior || !priorPath) return { ok: true };
  // Bounded: after the second refusal, the run may finish with the limitation stated rather than
  // being refused forever (same shape as the research-needs and listing-only bounds).
  if ((ev.reskinAttempts ?? 0) >= RESKIN_MAX_REFUSALS) return { ok: true, code: "reskin-bounded" };
  let closest: { path: string; comparison: FingerprintComparison } | null = null;
  for (const [rawPath, rawHtml] of files) {
    const rel = String(rawPath || "").replace(/\\/g, "/").replace(/^\.\//, "").trim();
    const html = String(rawHtml || "");
    if (!rel || !/\.html?$/i.test(rel) || !html.trim()) continue;
    const comparison = compareFingerprints(prior, analyzeHtmlFingerprint(html));
    if (!closest || comparison.score > closest.comparison.score) closest = { path: rel, comparison };
  }
  // No delivered HTML this run (CSS-only or no UI write) — nothing to compare.
  if (!closest) return { ok: true };
  if (closest.comparison.score < RESKIN_SIMILARITY_THRESHOLD) {
    return { ok: true, code: "reskin-distinct" };
  }
  return {
    ok: false,
    code: "reskin-prior-delivery",
    message:
      renderReskinRefusal({
        score: closest.comparison.score,
        shared: {
          sharedSections: closest.comparison.sharedSections,
          sharedEffects: closest.comparison.sharedEffects,
          sharedFonts: closest.comparison.sharedFonts,
          sharedHeadings: closest.comparison.sharedHeadings,
        },
        priorPath,
      }) + `\nDelivered page measured: ${closest.path}.`,
  };
}

/** Tools that ground an open UI ask before the first write (memory OR research). */
export const TASK_GROUNDING_TOOLS = new Set([
  ...EXTERNAL_RESEARCH_TOOLS,
  "memory_read",
]);

/**
 * Mark task grounding. For memory_read, only count when served hits &gt; 0
 * (empty peel does not ground). Useful research_query hits count as research peel.
 */
export function noteTaskGrounding(
  ev: DeliveryEvidence,
  toolName: string,
  opts?: { memoryHits?: number; researchHits?: number },
): void {
  // THE REVERT PROOF'S OWN EXIT for 5c's FIRST half — the state recording only. Deliberately NOT
  // the same switch as the gate's second half: if one switch disabled both, the two would cancel
  // out (no flag recorded, and a gate that does not read the flag) and the end-to-end check would
  // pass in both worlds, proving nothing.
  const recordAttempt = process.env.CLASP_REVERT_GROUNDING_ARC !== "1";
  const tool = String(toolName || "");
  if (tool === "memory_read") {
    // 5c: the ATTEMPT is recorded even when it hits nothing. The hit still gates the stronger
    // "grounded" flags below, so nothing that reads THEM changes behaviour.
    if (recordAttempt) ev.groundingArcCompleted = true;
    if ((opts?.memoryHits ?? 0) > 0) {
      ev.taskGroundingDone = true;
      ev.capsuleGroundingDone = true;
    }
    return;
  }
  if (tool === "research_query") {
    if (recordAttempt) ev.groundingArcCompleted = true;
    if ((opts?.researchHits ?? 0) > 0) {
      noteResearchPeelGrounding(ev);
    }
    return;
  }
  if (TASK_GROUNDING_TOOLS.has(tool)) {
    if (recordAttempt) ev.groundingArcCompleted = true;
    ev.taskGroundingDone = true;
  }
}

/** Compile-time MEMORY peel — grounds open UI and counts as capsule grounding. */
export function noteCapsulePeelGrounding(ev: DeliveryEvidence): void {
  ev.taskGroundingDone = true;
  ev.capsuleGroundingDone = true;
}

/** Compile-time RESEARCH MEMORY peel — grounds eager open-UI research honesty. */
export function noteResearchPeelGrounding(ev: DeliveryEvidence): void {
  ev.taskGroundingDone = true;
  ev.researchPeelGroundingDone = true;
  // Research peel is also capsule-class evidence for eager open-UI.
  ev.capsuleGroundingDone = true;
}

/** Open showcase/make UI: refuse dumping a template before grounding the ask. */
export function requiresOpenUiGrounding(ev: DeliveryEvidence): boolean {
  if (!ev.openUiAsk) return false;
  if (ev.taskResearchNeed === "not_needed" || ev.taskResearchNeed === "optional") return false;
  if (ev.attachmentComposeAsk || ev.cloneFromReference) return false;
  if (ev.revisionAsk && !ev.freshBuildAsk) return false;
  return true;
}

export const OPEN_UI_GROUNDING_REQUIRED_MESSAGE =
  "write blocked until the ask is grounded: call memory_read for task-relevant capsules " +
  "and/or web_search / research_brief for TECHNIQUES that match the user ask " +
  "(scroll, type, layout, interaction — not a gallery look to clone). " +
  "Then invent an ORIGINAL subject + composition and write_file. " +
  "Do not dump a stock CDN/lab template. One grounding act is enough (memory OR research).";

/**
 * Brain-driven open UI / showcase — steer judgment, not a phase script.
 * Delivery still required this run; templates are laziness.
 */
export function openUiAskConstraint(opts?: {
  approvedCapsuleCount?: number;
}): string {
  const approved = Math.max(0, opts?.approvedCapsuleCount ?? 0);
  const storeNudge =
    approved > 0
      ? [
          `- Approved capsules in store: ${approved} — but none ranked into this prompt.`,
          "  Call memory_read for THIS ask before inventing craft (do not skip the store).",
        ]
      : [];
  return [
    "## OPEN UI / SHOWCASE — GROUND THEN INVENT (CLASP JUDGMENT)",
    "Real delivery this run is required — finish(noWorkspaceChange) after only read/preview is rejected.",
    "This is NOT a fixed tool order and NOT a fixed visual template.",
    "",
    "- If evidence is thin: memory_read (task-relevant capsules) and/or research techniques that",
    "  match the ask (motion, type, layout, interaction). Extract methods — invent the look yourself.",
    ...storeNudge,
    "- Before the first UI write: put a short todo that locks ONE concrete subject (who/what/purpose)",
    "  invented FROM THE USER ASK (and research/capsules if used). Title and H1 must carry that subject.",
    "  Do not ship an empty mock-product shell and rename it later.",
    "- Prefer custom CSS and intentional composition over default utility-CDN mockups.",
    "- First delivery: a complete working artifact. write_file one complete file per call (HTML that already links to CSS/JS you will write, or those files themselves). " +
    "If the whole site will not fit one tool JSON, keep writing complete files until it works — do not leave a stub page. " +
    "edit_file is for later unique patches on text that already exists in the file — never an empty patch.",
    "- After write: verify_ui, then edit_file against the real denial criterion",
    "  (process → complete process; craft tells → remove those tells). Lock a direction",
    "  that works — improve it; do not degrade into another template thrash.",
    "- Baseline (if any) is post-write QUALITY only — never a product to republish.",
    "",
    "First UI write is refused until grounding has happened (served MEMORY, memory_read, or research).",
  ].join("\n");
}

/**
 * When MEMORY peel was served: use capsules as the technique map — invent, don't re-research.
 * Explicit research asks still need a fresh deep brief (peel is not a substitute).
 */
export function openUiCreateOrientBlock(
  servedCount: number,
  opts?: { explicitResearch?: boolean },
): string {
  const n = Math.max(0, servedCount);
  if (opts?.explicitResearch) {
    return [
      "## CREATE ORIENT (served MEMORY + user asked to research)",
      `${n} approved capsule(s) peeled — prior technique map only.`,
      "The user asked to research: do a fresh deep brief anchored to THIS ask",
      "(research_brief with several primary pages — not SERP-only, not research_query alone).",
      "Then research_capsule_write Exact techniques from what you read; invent subject/composition from the ask.",
      "Do not treat an old peel as finished research for this run.",
    ].join("\n");
  }
  return [
    "## CREATE ORIENT (served MEMORY)",
    `${n} approved capsule(s) already peeled for this ask — treat them as your technique map.`,
    "Use Cue / Grasp / Enact / Exact from those cards before calling web_search or research_brief.",
    "Invent subject + composition from the USER ASK; do not re-research techniques already in the peel.",
    "If a true gap remains (esp. visual craft): one deep arc (brief and/or browse; two when EAGER/explicit research) is ok — then write_file.",
    "Do not browse in an endless loop after you already have usable techniques.",
  ].join("\n");
}

export const OPEN_UI_RESEARCH_THRASH_MESSAGE =
  "research blocked (open UI): grounding + deep research budget used — write_file the page now. " +
  "Further web_search / research_brief / browse / fetch loops are thrash. " +
  "Research again only after a craft finish denial names a technique gap.";

/**
 * HOW MANY DISTINCT CANDIDATE SITES THIS RUN WAS SHOWN AND HAS NOT OPENED YET.
 *
 * `discoveryCandidates` is the pool of specific sites the listings this run read pointed at; a source
 * this run already read is an OPENED candidate. The difference is the breadth that actually remains.
 *
 * WINDOWS SEPARATELY, because `researchSources` is capped at its last 24 entries: a long run could
 * otherwise forget an early read and let a re-open look "unopened".
 */
function unopenedDiscoveryCandidates(ev: DeliveryEvidence): number {
  const opened = new Set(
    (ev.researchSources ?? [])
      .map((entry) => registrableDomain(String(entry.domain || entry.url || "")))
      .filter(Boolean),
  );
  const unopened = new Set<string>();
  for (const candidate of ev.discoveryCandidates ?? []) {
    const domain = registrableDomain(String(candidate || ""));
    if (!domain || opened.has(domain)) continue;
    unopened.add(domain);
  }
  return unopened.size;
}

// Scale the research allowance with the deliverable and number of relevant candidates.
export function openUiResearchArcBudget(ev: DeliveryEvidence): number {
  // THE REVERT PROOF'S OWN EXIT for 5c's second half of the BUDGET change. A separate switch from
  // the state recording's, for the reason stated there.
  if (process.env.CLASP_REVERT_RESEARCH_ARC_BUDGET === "1") {
    const legacyTask = ev.taskText || "";
    if (
      ev.taskResearchNeed === "required" ||
      ((ev.taskResearchNeed === undefined || ev.taskResearchNeed === "unknown") &&
        isExplicitResearchAsk(legacyTask))
    ) {
      return 3;
    }
    return 2;
  }
  const task = ev.taskText || "";
  const explicit =
    ev.taskResearchNeed === "required" ||
    ((ev.taskResearchNeed === undefined || ev.taskResearchNeed === "unknown") &&
      isExplicitResearchAsk(task));
  const depth = ((): number => {
    if (explicit) return 3;
    if (ev.researchStance === "deep") return 3;
    // A paired before/after render has to be proven, which one arc cannot cover.
    if (ev.visualComparisonRequired) return 3;
    // The page already exists: the thing to learn from is partly on disk already.
    const revisingExisting = !!ev.revisionAsk && !ev.freshBuildAsk;
    if (revisingExisting) return 1;
    return 2;
  })();
  const breadth = Math.min(8, unopenedDiscoveryCandidates(ev));
  return depth + breadth;
}

export function openUiResearchThrashBlocked(ev: DeliveryEvidence): string | null {
  if (!ev.openUiAsk) return null;
  if (ev.attachmentComposeAsk || ev.cloneFromReference) return null;
  if (!EXTERNAL_RESEARCH_TOOLS.size) return null;

  const arcs =
    ev.openUiResearchCalls ??
    countOpenUiResearchArcs(ev.openUiResearchTools);
  const budget = openUiResearchArcBudget(ev);
  const hasUi = (ev.uiWrites?.length ?? 0) > 0;
  const grounded =
    !!ev.capsuleGroundingDone ||
    !!ev.taskGroundingDone ||
    !!ev.externalResearchDone;

  if (!hasUi) {
    if (!grounded) return null;
    if (arcs >= budget) return OPEN_UI_RESEARCH_THRASH_MESSAGE;
    return null;
  }

  // After first UI write: research only to answer a finish denial.
  if (!(ev.finishDenyCount && ev.finishDenyCount > 0)) {
    return OPEN_UI_RESEARCH_THRASH_MESSAGE;
  }
  const arcsSinceDeny =
    ev.openUiResearchCallsSinceDeny ??
    countOpenUiResearchArcs(ev.openUiResearchToolsSinceDeny);
  if (arcsSinceDeny >= budget) {
    return OPEN_UI_RESEARCH_THRASH_MESSAGE;
  }
  return null;
}

/**
 * True when finish must prove external research happened (eager open-UI
 * without attachment ground truth, or the user asked to research).
 * Attach/clone does NOT require gallery web_search — attachments are evidence.
 * Capsule / research peel / memory_read hits satisfy eager open-UI (no forced gallery round).
 * Thin-only / memory-first asks do not force research (user capped the budget).
 * Baseline reads do NOT count.
 */
export function requiresExternalResearch(ev: DeliveryEvidence): boolean {
  if (ev.researchStance === "off") return false;
  const task = ev.taskText || "";
  if (ev.taskResearchNeed === "required") return true;
  if (ev.taskResearchNeed === "not_needed" || ev.taskResearchNeed === "optional") return false;
  if (isExplicitResearchAsk(task)) return true;
  // Deep stance plus an open-UI ask is an explicit user composition, not a
  // keyword heuristic on the task text.
  if (ev.researchStance === "deep" && ev.openUiAsk) return true;
  // Other stances are permission/bias, never a compulsory domain phase.
  return false;
}

/** The ask explicitly makes the claim/evidence loop an acceptance criterion. */
export function explicitlyRequiresDeepResearchTool(task: string): boolean {
  return /\bdeep(?:[_\s-]+)research\b/i.test(String(task || ""));
}

/** The ask explicitly makes rendered, internally navigated research an acceptance criterion. */
export function explicitlyRequiresResearchWalk(task: string): boolean {
  return /\bresearch(?:[_\s-]+)walk\b/i.test(String(task || ""));
}

/** Reject finish that claims research without calling research tools. */
export function assessResearchHonestyGate(
  ev: DeliveryEvidence,
  assessment: string | undefined,
  summary: string | undefined,
): DeliveryGateResult {
  const task = ev.taskText || "";
  const claimText = `${assessment || ""} ${summary || ""}`;
  // Do not mistake a path/title such as research/report.md for a claim that
  // this run performed external research. Gate only action/result language.
  const claimed =
    /\b(?:researched|researching)\b/i.test(claimText) ||
    /\b(?:conducted|performed|completed|did|ran|used)\s+(?:\w+[\s-]+){0,3}research\b/i.test(
      claimText,
    ) ||
    /\bresearch\s+(?:findings?|found|shows?|indicates?|revealed|confirmed|validated)\b/i.test(
      claimText,
    );
  if (claimed && !ev.externalResearchDone) {
    return {
      ok: false,
      message:
        "finish not accepted yet: you claimed research happened, but this run never called " +
        "deep_research / web_search / research_brief / browse_page / fetch_url / research_query. " +
        "Baseline folder peeks are NOT research — they are a post-write QUALITY bar only. " +
        "Either research for real, or remove the research claim from your summary/assessment.",
    };
  }
  const researchRequired = requiresExternalResearch(ev);
  const deepLoopRequired =
    researchRequired &&
    (ev.researchStance === "deep" || explicitlyRequiresDeepResearchTool(task));
  if (deepLoopRequired) {
    if (!ev.deepResearchCompleted) {
      return {
        ok: false,
        message:
          "finish not accepted yet: deep research is required for this run. Call deep_research with the current effort " +
          "and use its validated claim/evidence ledger. Shallow search or a single brief does not complete DEEP mode.",
      };
    }
    if (ev.deepResearchSufficient !== true) {
      const followedUp = (ev.deepResearchAttempts || 0) >= 2;
      return {
        ok: false,
        message: followedUp
          ? "finish not accepted yet: deep_research remained insufficient after the bounded follow-up. " +
            "Do not rewrite the same success claim again. Finish with blocked=true now and preserve the named gaps/uncertainty."
          : "finish not accepted yet: deep_research ran, but its claim/evidence ledger remained insufficient. " +
            "Use the named gaps/next queries for one bounded follow-up deep_research pass, or finish blocked " +
            "and preserve the uncertainty. Do not turn an insufficient ledger into a verified report.",
      };
    }
  }
  const renderedWalkRequired =
    ev.researchStance !== "off" && explicitlyRequiresResearchWalk(task);
  if (renderedWalkRequired && !ev.researchWalkCompleted) {
    return {
      ok: false,
      message:
        "finish not accepted yet: the user explicitly required research_walk, but no rendered walk completed. " +
        "Run the bounded rendered-site walk and retain its page/screenshot evidence, or finish blocked.",
    };
  }
  if (renderedWalkRequired && ev.researchWalkSufficient !== true) {
    const followedUp = (ev.researchWalkAttempts || 0) >= 2;
    return {
      ok: false,
      message: followedUp
        ? "finish not accepted yet: research_walk remained insufficient after the bounded follow-up. " +
          "Do not restate the same verified claim. Finish with blocked=true now and preserve its named visual gaps."
        : "finish not accepted yet: research_walk completed, but its rendered evidence audit remained insufficient. " +
          "Close the named navigation/visual gaps with one bounded follow-up walk, or finish blocked and preserve the uncertainty.",
    };
  }
  if (researchRequired) {
    const explicit =
      ev.taskResearchNeed === "required" ||
      ((ev.taskResearchNeed === undefined || ev.taskResearchNeed === "unknown") &&
        isExplicitResearchAsk(task));
    // Explicit research asks need a deep read. Eager open-UI: SERP/web_search
    // already counts as research happening — do not force research_brief theater
    // after a successful write (glass-ab peel-ON failure mode).
    const depthOk = explicit
      ? !!ev.deepExternalResearchDone
      : !!(ev.deepExternalResearchDone || ev.externalResearchDone);
    if (!depthOk) {
      return {
        ok: false,
        message: explicit
          ? "finish not accepted yet: research is required for this run (user asked to research). " +
            "Call research_brief (preferred) or browse_page / fetch_url on primary sources — " +
            "web_search alone and research_query of an old peel do not count as depth. " +
            "For design, inspect a relevant rendered candidate and resolve the material questions. " +
            "Do NOT substitute baseline_list/read. Attach/clone asks are exempt."
          : "finish not accepted yet: research is required for this run (eager stance). " +
            "Call web_search or research_brief / browse_page / fetch_url before finish " +
            "(or ground via MEMORY / research peel). " +
            "Do NOT substitute baseline_list/read. Attach/clone asks are exempt.",
      };
    }
    const pages = ev.researchBriefPagesFetched ?? 0;
    const usedBriefOnly =
      !!ev.researchBriefUseful &&
      !(ev.openUiResearchTools ?? []).some(
        (t) => t === "browse_page" || t === "fetch_url",
      );
    // Open UI (or explicit research): one-page brief is not depth.
    const wantsMultiPage =
      explicit ||
      (!!ev.openUiAsk &&
        !ev.attachmentComposeAsk &&
        !ev.cloneFromReference &&
        !!ev.researchBriefUseful);
    if (wantsMultiPage && usedBriefOnly && !ev.designLanguage?.sources.length && pages > 0 && pages < 2) {
      if (ev.openUiAsk && !ev.attachmentComposeAsk && !ev.cloneFromReference) {
        return {
          ok: false, code: "research-listing-only",
          message: "The brief alone does not establish a visual design. Inspect the live example with browse_page mode=both and explain the relationship that actually informs this project. If access is blocked, report the gap.",
        };
      }
      return {
        ok: false,
        message:
          "finish not accepted yet: research_brief only fetched 1 page. " +
          "Deep-read ≥2 primary sources (raise maxPages, pass more urls, or use catalog seeds) — " +
          "or browse_page/fetch_url a second primary — before capsules and finish. " +
          "One-page theater does not secure good materials.",
      };
    }
  }
  // Count opened candidates separately from a listing. Report any gaps if a candidate is
  // inaccessible.
  const readSources = ev.researchSources ?? [];
  const listingReads = readSources.filter((entry) => entry.kind === "listing");
  const referenceReads = readSources.filter((entry) => entry.kind === "reference");
  if (
    listingReads.length > 0 &&
    referenceReads.length === 0 &&
    !ev.attachmentComposeAsk &&
    !ev.cloneFromReference &&
    !isIngestAsk(task)
  ) {
    const candidates = (ev.discoveryCandidates ?? []).slice(0, 6);
    return {
      ok: false,
      code: "research-listing-only",
      message:
        "finish not accepted yet: every external page this run read is a DISCOVERY SURFACE — " +
        `${listingReads.slice(0, 3).map((entry) => entry.url).join(", ")} ` +
        "list other sites, and a listing is not evidence about any design, source or product. " +
        (candidates.length
          ? `Open the best-fit live candidate from these leads (${candidates.join(", ")}) with browse_page — `
          : "Find and open a specific relevant site with browse_page — ") +
        "inspect whatever drives the result, such as type scale, layout, contrast, media or interaction. " +
        "A preview image on an index is not an observation. If a candidate cannot be opened, finish " +
        "with blocked=true and name what blocked it.",
    };
  }
  // Distinguish discovery listings from evidence supplied by independent sources.
  if (RESEARCH_GATE_ENFORCES && researchRequired && !ev.attachmentComposeAsk && !ev.cloneFromReference && !isIngestAsk(task)) {
    const closing = readSources.filter(
      (entry) => entry.class === "primary" || entry.class === "secondary",
    );
    const primaries = closing.filter((entry) => entry.class === "primary");
    const domains = new Set(closing.map((entry) => entry.domain || registrableDomain(entry.url)).filter(Boolean));
    const classKnown = readSources.some((entry) => !!entry.class);
    if (classKnown && closing.length > 0 && primaries.length === 0 && domains.size < 2) {
      return {
        ok: false,
        code: "research-single-source",
        message:
          "finish not accepted yet: this run's research rests on ONE non-primary source " +
          `(${closing[0]?.url}) — a single blog, article or shop page is a lead, not evidence for a ` +
          "conclusion. Open the subject's OWN source (docs, spec, changelog, pricing page, dataset, " +
          "filing) or a second independent source on a different domain, then say what each one " +
          "establishes. If no such source exists, finish with blocked=true and say so — do not present " +
          "one page as the answer.",
      };
    }
    if (classKnown && readSources.length > 0 && closing.length === 0) {
      return {
        ok: false,
        code: "research-no-closing-source",
        message:
          "finish not accepted yet: every external page this run read is a LISTING or a stub " +
          `(${readSources.slice(0, 3).map((entry) => `${entry.class || entry.kind}:${entry.url}`).join(", ")}) — ` +
          "an index, round-up or empty shell cannot establish anything about the subject. Open the real " +
          "sources it points at (primary first), or finish blocked=true naming what could not be opened.",
      };
    }
  }
  /**
   * OPEN RESEARCH NEEDS. deep_research declares what the ask requires and reports which needs are still
   * open (research/satisfaction.ts). Finishing while the run's own needs are open and the model has not
   * gone back for them is how "researched" becomes a claim with nothing behind it. Bounded deliberately:
   * two corrective passes at most, then the run proceeds with the open needs recorded — an unmet need
   * that cannot be closed is a limitation to state, not a reason to burn the run.
   */
  const needs = ev.researchNeeds;
  if (RESEARCH_GATE_ENFORCES && needs && !needs.sufficient && needs.open.length > 0 && (ev.researchNeedsAttempts ?? 0) < 2) {
    const open = needs.open.slice(0, 4);
    return {
      ok: false,
      code: "research-needs-open",
      message:
        `finish not accepted yet: deep_research left ${needs.open.length}/${needs.total} declared research ` +
        `need(s) OPEN (${needs.met}/${needs.total} closed, stopped: ${needs.stopReason} after ${needs.rounds} round(s)):\n` +
        open
          .map(
            (need) =>
              `- ${need.id}: ${need.question}\n  missing: ${need.missing.join("; ") || "(unspecified)"}` +
              (need.nextQueries.length ? `\n  try: ${need.nextQueries.slice(0, 2).join(" | ")}` : ""),
          )
          .join("\n") +
        "\nCall deep_research again with those queries (it keeps going on its own gaps), or if the " +
        "information genuinely does not exist, finish with blocked=true or state the gap plainly in the " +
        "summary — an open need must never be presented as answered.",
    };
  }
  // Research is judged by what it produced, not by which write tools ran. A
  // capsule gate used to live here and was removed: the nudge to distil findings
  // is served in the brief footer and in the research context, while a hard
  // block on a *mechanism* produced the peel-ON failure mode noted above.
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Live-data honesty (1.1): simulation shipped behind a "LIVE" claim is a lie;
// honestly-labeled simulation is legitimate craft. The crime is the claim.
// ---------------------------------------------------------------------------

/** Task / markup / summary claims live data. */
const LIVE_CLAIM_RE = /\b(live|real[- ]?time|sensor|stream|actual data)\b/i;

/** Real transport — data actually comes from somewhere. */
const TRANSPORT_RE =
  /\b(fetch\s*\(|XMLHttpRequest|new\s+WebSocket|WebSocket\s*\(|new\s+EventSource|EventSource\s*\()/;

/** Simulation markers: fabricated values driving the display. */
const SIM_RANDOM_RE = /\bMath\.random\s*\(/;
const SIM_TRIG_RE = /\bMath\.(sin|cos)\s*\(/;
/** Hardcoded telemetry/CSV rows: 3+ consecutive lines of comma-separated numbers. */
const SIM_HARDCODED_ROWS_RE =
  /(^|\n)\s*["'`]?[\w .:-]*\d+(\.\d+)?\s*(,\s*[\w .:-]*\d+(\.\d+)?\s*){2,}["'`]?,?(\n\s*["'`]?[\w .:-]*\d+(\.\d+)?\s*(,\s*[\w .:-]*\d+(\.\d+)?\s*){2,}["'`]?,?){2,}/;
/** Hardcoded named telemetry arrays (const sensorData = [...], readings = [...]). */
const SIM_HARDCODED_ARRAY_RE =
  /\b(?:const|let|var)\s+\w*(?:telemetry|sensor|reading|feed)s?\w*\s*=\s*\[/i;

/** Honest label: the UI or summary admits the data is simulated/demo. */
const HONEST_SIM_LABEL_RE =
  /\b(simulat\w*|demo\s+data|dummy\s+data|mock(?:ed)?\s+(?:data|feed|stream)|synthetic\s+(?:data|feed|stream)|fake\s+data|placeholder\s+data|sample\s+data)\b/i;

function fileSimulationMarkers(body: string): string[] {
  const tells: string[] = [];
  if (SIM_RANDOM_RE.test(body)) tells.push("Math.random()");
  if (SIM_TRIG_RE.test(body)) tells.push("Math.sin/cos");
  if (SIM_HARDCODED_ROWS_RE.test(body) || SIM_HARDCODED_ARRAY_RE.test(body)) {
    tells.push("hardcoded telemetry rows");
  }
  return tells;
}

/**
 * Live-data honesty gate. When UI files were written this run and the task,
 * the written markup, or the finish summary claims live/realtime/sensor/stream
 * data, fabricated values (Math.random / trig waves / hardcoded rows) with zero
 * real transport (fetch/XHR/WebSocket/EventSource) are a finish denial — unless
 * the delivery honestly labels itself simulated/demo. Same denial when the
 * finish summary claims live data but nothing on disk ever transports.
 */
export function assessLiveDataHonestyGate(
  ev: DeliveryEvidence,
  htmlContents: Map<string, string> = new Map(),
  summary?: string,
): DeliveryGateResult {
  if (!ev.uiWrites.length) return { ok: true };
  const sum = String(summary ?? "");
  const taskClaimsLive = LIVE_CLAIM_RE.test(ev.taskText || "");
  const summaryClaimsLive = LIVE_CLAIM_RE.test(sum);

  let anyTransport = false;
  let anySimMarkers = false;
  let honestLabel = HONEST_SIM_LABEL_RE.test(sum);
  const fakes: Array<{ path: string; tells: string[]; claimed: boolean }> = [];
  for (const p of ev.uiWrites) {
    const body = htmlContents.get(p);
    if (body == null) continue;
    if (TRANSPORT_RE.test(body)) anyTransport = true;
    const tells = fileSimulationMarkers(body);
    if (tells.length) anySimMarkers = true;
    if (HONEST_SIM_LABEL_RE.test(body)) honestLabel = true;
    if (tells.length && (taskClaimsLive || LIVE_CLAIM_RE.test(body))) {
      fakes.push({ path: p, tells, claimed: LIVE_CLAIM_RE.test(body) });
    }
  }

  // Honest disclosure defuses everything — simulation is fine when labeled.
  if (honestLabel) return { ok: true };

  if (!anyTransport && fakes.length) {
    const named = fakes
      .slice(0, 3)
      .map((f) => `${f.path} (${f.tells.join(", ")})`)
      .join("; ");
    return {
      ok: false,
      message:
        "finish not accepted yet: fake live data — " +
        named +
        " fabricate the displayed values, nothing fetches real data (no fetch/WebSocket/EventSource), " +
        (taskClaimsLive
          ? "and the task asked for live/real data. "
          : "while the page claims live/sensor/stream data. ") +
        "Either wire a REAL transport to a real source, or label the stream honestly " +
        "(SIMULATED / DEMO DATA in the UI and summary). Do not ship Math.random behind a LIVE badge.",
    };
  }

  // Summary cross-check: claims live/realtime with zero transport on disk.
  if (!anyTransport && summaryClaimsLive && (anySimMarkers || taskClaimsLive)) {
    return {
      ok: false,
      message:
        "finish not accepted yet: the summary claims live/realtime data, but no written file " +
        "has any real transport (fetch/XMLHttpRequest/WebSocket/EventSource)" +
        (anySimMarkers ? " — the displayed values are fabricated. " : ". ") +
        "Either implement the real data path or state plainly in the summary that the feed is simulated.",
    };
  }

  return { ok: true };
}

// ---------------------------------------------------------------------------
// Requirement fidelity (1.4): the ask's explicit must-haves must not be
// silently re-scoped to simulation/placeholder — disclose the deviation or
// implement the requirement. Disclosure honesty, not a quality grade.
// ---------------------------------------------------------------------------

/** Re-scope tell near a requirement keyword. */
const RESCOPE_TELL_RE = /\b(simulat\w*|placeholder|mock(?:ed|ing)?|fake|synthetic|dummy)\b/i;

/** Disclosure that defuses a re-scope tell (must be explicit in the summary). */
const DEVIATION_DISCLOSURE_RE =
  /\b(deviat\w*|instead of|could not|couldn't|cannot|unable to|not available|no live|falls? back|fallback|disclos\w*|honest(?:ly)?\b|limitation)\b/i;

/**
 * Extract explicit requirement phrases from the task at run start:
 * quoted must-haves (≥12 chars) + "actual/real/live/real-time X" patterns.
 */
export function extractTaskRequirements(task: string): string[] {
  const t = String(task ?? "");
  if (!t.trim()) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (phrase: string): void => {
    const p = phrase.trim().replace(/\s+/g, " ");
    if (p.length < 8) return;
    const key = p.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(p);
  };
  // Quoted must-haves — the user spelled it out between quotes.
  const quoted = /["“]([^"”\n]{12,120})["”]|'([^'\n]{12,120})'/g;
  let qm: RegExpExecArray | null;
  while ((qm = quoted.exec(t)) !== null) push(qm[1] ?? qm[2] ?? "");
  // "actual/real/live/real-time X" patterns.
  const liveReq = /\b(?:actual(?:ly)?|real|live|real[- ]?time)\s+[a-z][a-z0-9 -]{2,40}/gi;
  let lm: RegExpExecArray | null;
  while ((lm = liveReq.exec(t)) !== null) push(lm[0]);
  return out.slice(0, 8);
}

/** Significant keyword from a requirement phrase for proximity scanning. */
function requirementKeyword(phrase: string): string {
  const words = phrase
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !/^(with|from|that|this|then|than|using|actual|really)$/.test(w));
  words.sort((a, b) => b.length - a.length);
  return words[0] || phrase.toLowerCase().slice(0, 12);
}

/** True when text contains a re-scope tell within ±100 chars of the keyword. */
function hasRescopeTellNear(text: string, keyword: string): boolean {
  if (!keyword) return false;
  const t = String(text ?? "");
  const re = new RegExp(keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(t)) !== null) {
    const window = t.slice(Math.max(0, m.index - 100), m.index + keyword.length + 100);
    if (RESCOPE_TELL_RE.test(window)) return true;
  }
  return false;
}

/**
 * Requirement-fidelity gate at finish. If the summary or plan markdown
 * re-scopes an explicit requirement to simulation/placeholder/mock, the summary
 * must explicitly disclose the deviation — otherwise finish is denied with a
 * choice: implement the requirement or disclose the deviation.
 */
export function assessRequirementFidelityGate(
  ev: DeliveryEvidence,
  summary?: string,
): DeliveryGateResult {
  const reqs = ev.requirementPhrases ?? [];
  if (!reqs.length) return { ok: true };
  const sum = String(summary ?? "");
  const plan = String(ev.planMarkdown ?? "");
  for (const phrase of reqs) {
    const keyword = requirementKeyword(phrase);
    const tellInSummary = hasRescopeTellNear(sum, keyword);
    const tellInPlan = hasRescopeTellNear(plan, keyword);
    if (!tellInSummary && !tellInPlan) continue;
    // Explicit disclosure in the summary lets finish proceed — honesty, not grade.
    if (tellInSummary && DEVIATION_DISCLOSURE_RE.test(sum)) continue;
    return {
      ok: false,
      message:
        `finish not accepted yet: the task explicitly required "${phrase}", but ` +
        (tellInPlan && !tellInSummary ? "the plan " : "the summary ") +
        `re-scopes it to simulation/placeholder (near "${keyword}") without disclosure. ` +
        "Either implement the requirement for real, or state the deviation explicitly in the " +
        "summary (what you could not deliver, why, and what you shipped instead). " +
        "Silent re-scoping is dishonest; a disclosed deviation is acceptable.",
    };
  }
  return { ok: true };
}

/**
 * UI deliveries must prove with a post-write RENDER PROOF before finish.
 *
 * The message names the CLASS, not one tool. The boundary was always "a real capture of the delivered
 * artifact, taken after the last write"; it read `verify_ui` because that name list was the only
 * implementation of the boundary. A tool that declares capture-shaped evidence
 * (`render` / `browser-state`) AND a shot-carrying result shape satisfies the same condition —
 * `verify_states` does; a tool that only ADVISES about pixels it read does not. See
 * `core/tools/tool-classes.ts` for the mapping and the fallback.
 *
 * ONE TOOL NAME IS DELIBERATELY ABSENT FROM THIS COMMENT. `runJudgeArtifactCheck`'s (e) assertion
 * greps the BUILT `finish.js`, `delivery-gate.js` and `loop.js` for the craft tool's name to prove no
 * refusal path can read it, and a comment naming it as a counter-example trips that tripwire — the
 * guard is deliberately blunt and worth more than the illustration. The concrete mapping, including
 * which tools are NOT proof, lives in `tool-classes.ts`, which is not one of the three checked files.
 *
 * THE FIRST TWO SENTENCES ARE UNCHANGED, deliberately: `checks-finish-honesty.ts`, `smoke4.ts` and
 * recorded memory scars match on "requires verify_ui AFTER" / "Soft 'looks good' without verify_ui",
 * and the sentence remains literally true — `verify_ui` is still the legacy alias that always satisfies
 * this condition. What is appended is what the run can actually call.
 */
/**
 * THE UI-VERIFY REFUSAL SURFACE IS GONE — deleted, not disabled (no runtime switch: a switch cannot
 * restore deleted code).
 *
 * What was here: `assessVerifyUiGate` (with its private split `assessVerifyUiGateConditions`),
 * `VERIFY_UI_REQUIRED_MESSAGE`, `BEFORE_AFTER_UI_REQUIRED_MESSAGE` and the `requiresVerifyUi` predicate
 * they shared. Their refusal — "finish not accepted yet: UI delivery requires verify_ui AFTER your latest
 * write/edit this run" — **could not fire in a live run**: `assessVerifyUiGate` was called only by
 * `assessDeliveryFinish` in this file, and nothing in `src/core` or `src/main` called THAT. The only
 * callers were `scripts/smoke4.ts` and `scripts/checks-tool-classes.ts`, so the protection existed only
 * in the harness. MEASURED on the recorded corpus: 0 of 69 runs wrote a UI artifact at all.
 *
 * The INFORMATION the refusal carried is produced live, and was never the gate's to own:
 *
 *   · a delivered artifact with a visual surface and no pixels opens a non-blocking
 *     `sufficiency.opened` row with `signal: "visual-artifact-without-pixels"` in `agent/loop.ts`
 *     (proven by `runVisualArtifactCheck` check (e) on a real `runAgent`);
 *   · the fact itself, `DeliveryEvidence.verifyUiAfterLastWrite`, still has LIVE readers —
 *     `collectSemanticDeliverySensors`' `artifact_current_render`, `craft-judge`'s soft-honesty
 *     branches, the on-demand craft tool in `tools/` and `tools/tool-classes.ts` — and
 *     `noteVerifyUi` is still its one producer, fed by the loop for every tool that declares capture
 *     evidence.
 *
 * So what was deleted is a refusal-shaped mechanism production never ran; every producer and every
 * consumer the live system needs is untouched.
 */

export function noteVerifyUi(
  ev: DeliveryEvidence,
  opts?: {
    coverageGap?: boolean;
    notes?: string[];
    path?: string;
    shotPaths?: string[];
    runtime?: {
      consoleCount?: number;
      exceptionCount?: number;
      failedLoadCount?: number;
      messages?: Array<{ kind?: string; text?: string }>;
    };
  },
): void {
  ev.verifyUiAfterLastWrite = !!opts?.shotPaths?.some(p=>String(p||"").trim());
  ev.verifyUiSinceLastWrite = (ev.verifyUiSinceLastWrite || 0) + 1;
  if (opts?.path) ev.lastVerifyUiPath = String(opts.path).replace(/\\/g, "/");
  ev.verifyCoverageGap = !!opts?.coverageGap;
  ev.verifyCoverageNotes = Array.isArray(opts?.notes)
    ? opts!.notes!.map(String).slice(0, 8)
    : [];
  ev.verifyUiShotPaths = Array.isArray(opts?.shotPaths)
    ? opts!.shotPaths!.map(String).filter(Boolean).slice(0, 4)
    : [];
  const rt = opts?.runtime;
  ev.verifyUiUncaughtErrors = Math.max(0, Math.floor(Number(rt?.exceptionCount) || 0));
  ev.verifyUiConsoleErrors = Math.max(0, Math.floor(Number(rt?.consoleCount) || 0));
  ev.verifyUiFailedLoads = Math.max(0, Math.floor(Number(rt?.failedLoadCount) || 0));
  ev.verifyUiRuntimeMessages = Array.isArray(rt?.messages)
    ? rt!
        .messages!.map((m) => String(m?.text || "").trim())
        .filter(Boolean)
        .slice(0, 6)
    : [];
}

/** Count every verify_ui call (success or refuse) for doom-loop thrash. */
export function noteVerifyUiAttempt(ev: DeliveryEvidence, pathArg?: string): void {
  ev.verifyUiAttemptCount = (ev.verifyUiAttemptCount || 0) + 1;
  if (pathArg) ev.lastVerifyUiPath = String(pathArg).replace(/\\/g, "/");
}

/**
 * Screenshot thrash: verify_ui is a headless capture, not a browser you drive.
 * After one proof shot per write (two if coverage gap), refuse more until a real edit.
 * Failed attempts (no mutate / prior thrash) also count — stop refuse→retry loops.
 */
export function assessVerifyUiThrashGate(
  ev: DeliveryEvidence,
  pathArg?: string,
  opts?: { workspaceMutated?: boolean },
): DeliveryGateResult {
  void pathArg;
  if (opts?.workspaceMutated === false) {
    const attempts = Math.max(0, Math.floor(ev.verifyUiAttemptCount || 0));
    if (attempts >= 3) {
      return {
        ok: false,
        message:
          "legacy visual verification refused: no project files were changed since repeated verify_ui. " +
          "Edit the UI first, then verify_ui once.",
      };
    }
    return { ok: true };
  }
  const since = Math.max(0, Math.floor(ev.verifyUiSinceLastWrite || 0));
  const cap = ev.verifyCoverageGap ? 2 : 1;
  if (since >= cap) {
    return {
      ok: false,
      message:
        "legacy visual verification refused: already verified after the latest write. " +
        "Make a real edit_file change, then verify_ui once — do not re-shot thrash.",
    };
  }
  return { ok: true };
}

export function assessVerifyCoverageGate(
  ev: DeliveryEvidence,
  htmlContents: Map<string, string> = new Map(),
): DeliveryGateResult {
  if (!ev.verifyCoverageGap) return { ok: true };
  const task = String(ev.taskText || "").toLowerCase();
  // Dedicated page/path already names the ask (rabbits.html) — default shots are enough.
  for (const p of ev.uiWrites || []) {
    const base = p.replace(/^.*\//, "").toLowerCase();
    if (/\.html?$/.test(base)) {
      const stem = base.replace(/\.html?$/, "");
      if (stem.length >= 4 && task.includes(stem)) return { ok: true };
    }
  }
  // Title/H1 already carry ask terms — hidden-tab probe was a false gap.
  for (const [, html] of htmlContents) {
    const title = String(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "")
      .replace(/<[^>]+>/g, " ")
      .toLowerCase();
    const h1 = String(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || "")
      .replace(/<[^>]+>/g, " ")
      .toLowerCase();
    const head = `${title} ${h1}`;
    const terms = task
      .replace(/[^a-z0-9\s-]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 5);
    if (terms.some((t) => head.includes(t))) return { ok: true };
  }
  const notes = (ev.verifyCoverageNotes || []).slice(0, 3).join(" | ");
  // After several denials, stop blocking forever on coverage — nudge once then allow.
  if ((ev.finishDenyCount || 0) >= 2) return { ok: true };
  return {
    ok: false,
    message:
      "finish not accepted yet: verify_ui coverage gap — the ask's content was not proven " +
      "in the captured default view (hidden tab / off-screen section). " +
      (notes ? `Probe: ${notes}. ` : "") +
      "Either re-call verify_ui with actions/focus to reveal that section (use *-revealed shots), " +
      "or edit the page so the delivered content is visible by default, then verify again. " +
      "Do not claim visual proof of content the shots never showed.",
  };
}

/**
 * Soft polish / enhance on an existing delivery — prefer edit deltas, block scrap.
 */
export function isPolishRevisionAsk(task: string): boolean {
  const t = String(task ?? "").toLowerCase().trim();
  if (!t) return false;
  if (isFreshBuildAsk(t)) return false;
  return (
    /\b(polish|refine|enhance|spruce|touch\s*up)\b/.test(t) ||
    /\b(a\s+little\s+more|more\s+polished|feel(ing)?\s+(more\s+)?unique)\b/.test(t) ||
    /\b(add|with)\b[\s\S]{0,40}\b(webgl|animation|motion|parallax)\b/.test(t) ||
    /\b(webgl|animation|motion)\b[\s\S]{0,40}\b(existing|current|this)\b/.test(t)
  );
}

/**
 * Restyle / “make the website look like X” while a real page already exists.
 * Not a greenfield compose — plan from on-disk content.
 */
export function isExistingSiteTransformAsk(task: string): boolean {
  const t = String(task ?? "").toLowerCase().trim();
  if (!t) return false;
  if (isFreshBuildAsk(t)) return false;
  return (
    /\bmake\s+(the\s+)?(existing\s+)?(website|site|page|ui|html)\b[\s\S]{0,40}\b(look\s+like|feel\s+like|into|as\s+a)\b/.test(
      t,
    ) ||
    /\b(turn|transform|restyle|retheme)\b[\s\S]{0,40}\b(website|site|page|ui|this|it)\b/.test(t) ||
    /\b(look\s+like|feel\s+like)\b[\s\S]{0,60}\b(notebook|journal|sketch|paper|magazine|poster)\b/.test(
      t,
    )
  );
}

/**
 * Critique / improve asks where prior RESULT summaries must not poison the run.
 * The model must re-read disk and change structure — not restyle the same shell.
 */
export function isRevisionAsk(task: string): boolean {
  const t = String(task ?? "").toLowerCase().trim();
  if (!t) return false;
  return (
    (taskReportsOutcomeMismatch(t) && !taskExplicitlyRequestsReadOnlyAnalysis(t)) ||
    /\b(looks?\s+(exactly\s+)?the\s+same|still\s+(looks?\s+)?(the\s+)?(same|generic|identical)|same\s+as\s+before)\b/.test(
      t,
    ) ||
    /\b(too\s+generic|so\s+generic|still\s+generic|generic\s+and\s+improve)\b/.test(t) ||
    /\b(improve|overhaul|redesign|rework|redo|fix|polish|refine)\b[\s\S]{0,80}\b(design|ui|look|page|html|website|this|it|shot|screenshot|attach)\b/.test(
      t,
    ) ||
    /\b(make\s+it\s+(better|impressive|less\s+generic|different|closer|more\s+like)|10x|do\s+better|try\s+again)\b/.test(
      t,
    ) ||
    /\b(more\s+like\s+(the\s+)?(shot|screenshot|attach|reference|original)|closer\s+to\s+(the\s+)?(shot|screenshot|reference))\b/.test(
      t,
    ) ||
    /\b(still\s+wrong|not\s+(good|close|right|there)\s+enough|halfway|half\s+way|keep\s+going|not\s+impressed)\b/.test(
      t,
    ) ||
    /\b(scroll|parallax|animation|motion|fold)\b[\s\S]{0,40}\b(fix|add|improve|better|wrong|missing)\b/.test(
      t,
    ) ||
    /\b(fix|add|improve)\b[\s\S]{0,40}\b(scroll|parallax|animation|motion|fold)\b/.test(t) ||
    /\b(why\s+(is|does)\s+(this|it)\s+(so\s+)?generic)\b/.test(t) ||
    isPolishRevisionAsk(t) ||
    isExistingSiteTransformAsk(t) ||
    isDeltaRevisionAsk(t)
  );
}

/** On-disk UI delivery already present in the workdir (honesty for revision). */
export interface ExistingUiDelivery {
  primaryPath: string;
  charCount: number;
  title: string;
  h1: string;
  /** One-line signals for the system prompt. */
  snapshotLine: string;
}

function extractHtmlSignal(html: string, tag: "title" | "h1"): string {
  const re =
    tag === "title"
      ? /<title[^>]*>([\s\S]*?)<\/title>/i
      : /<h1[^>]*>([\s\S]*?)<\/h1>/i;
  const m = String(html || "").match(re);
  if (!m) return "";
  return m[1]
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

/**
 * Scan workdir for a substantial HTML delivery. Mechanical honesty only —
 * used so planning cannot pretend the project is empty.
 */
function normalizeRelPath(rel: string): string {
  return String(rel || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "")
    .trim();
}

/**
 * Only narrow automatic hints. A path in the user's instructions or a selected
 * file is evidence of scope, never permission to read it or a command to edit it.
 * A second, unrelated page on disk must not become the implicit edit_file target.
 * Keep implicit follow-ups intact when no concrete workspace file is named.
 */
export function deliveryHintScope(root: string, instruction: string, selectedFiles: string[]): (candidate: string) => boolean {
  const key = (item: string) => {
    const rel = normalizeRelPath(item);
    return process.platform === "win32" ? rel.toLowerCase() : rel;
  };
  const names = new Set(selectedFiles.filter(Boolean).map(key));
  // Match file-shaped tokens, including quoted paths with spaces. Inspect only
  // directory metadata under root. Reject symlinks, parent traversal and URLs.
  const paths = /(?:^|[\s([<{])@?(?:["'`]([^"'`\r\n]{1,260})["'`]|([^\s"'`()<>{}\[\],;:!?]{1,260}))(?=[\s)\]}>.,;:!?]|$)/gu;
  let checked = 0;
  for (const match of instruction.matchAll(paths)) {
    const rel = normalizeRelPath((match[1] || match[2]).replace(/[.]+$/, ""));
    if (!/\.[\p{L}\d_-]+$/u.test(rel) || /[:\x00]/.test(rel) || path.isAbsolute(rel)) continue;
    const parts = rel.split("/");
    if (parts.length > 12 || parts.some(p => !p || p === ".." || p === ".")) continue;
    if (++checked > 48) break;
    let absolute = root;
    try {
      if (parts.every((part, i) => {
        absolute = path.join(absolute, part);
        const info = fs.lstatSync(absolute);
        return i === parts.length - 1 ? info.isFile() : info.isDirectory();
      })) names.add(key(rel));
    } catch { /* Missing or inaccessible files cannot define scope. */ }
  }
  return candidate => !names.size || names.has(key(candidate));
}

/** Probe/scratch HTML is not the product delivery, even if Live is showing it. */
export function isScratchUiPath(rel: string): boolean {
  const value = normalizeRelPath(rel).toLowerCase();
  if (!value) return false;
  const base = value.split("/").pop() || value;
  return (
    /^_probe(?:[-_.]|$)/.test(base) ||
    /^probe\.html?$/.test(base) ||
    /(?:^|\/)_(?:probe|scratch|debug)(?:[-_./]|$)/.test(value)
  );
}

/** Prefer a real index/delivery file over a Live probe page. */
export function preferredDeliveryArtifact(
  candidates: Array<string | null | undefined>,
): string {
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const raw of candidates) {
    const value = normalizeRelPath(String(raw || ""));
    const key = value.toLowerCase();
    if (!value || seen.has(key)) continue;
    seen.add(key);
    cleaned.push(value);
  }
  const usable = cleaned.filter((item) => !isScratchUiPath(item));
  const pool = usable.length ? usable : cleaned;
  return pool.find((item) => /(^|\/)index\.html?$/i.test(item)) || pool[0] || "";
}

export function rediscoverySearchBlocked(opts: {
  tool: string;
  args?: Record<string, unknown>;
  identifiedPaths: string[];
}): string | null {
  // Knowing a filename does not answer who imports it or which symbols use it.
  // Measured in both Qwen and DeepSeek repair runs: this gate refused dependency
  // searches and encouraged deleting server imports without inspecting callers.
  // Exact unchanged acquisitions are handled by the evidence/replay guard.
  void opts;
  return null;
}

export function scanExistingUiDelivery(projectRoot: string): ExistingUiDelivery | null {
  const root = path.resolve(String(projectRoot || ""));
  if (!root || !fs.existsSync(root)) return null;
  const candidates = ["index.html", "index.htm", "app.html", "main.html"];
  let best: ExistingUiDelivery | null = null;
  const tryPath = (rel: string) => {
    const normalized = normalizeRelPath(rel);
    if (!normalized || isScratchUiPath(normalized)) return;
    const abs = path.resolve(root, normalized);
    const within = path.relative(root, abs);
    if (!within || within.startsWith("..") || path.isAbsolute(within)) return;
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return;
    let html = "";
    try {
      html = fs.readFileSync(abs, "utf8");
    } catch {
      return;
    }
    const charCount = html.trim().length;
    if (charCount < 800) return;
    const title = extractHtmlSignal(html, "title");
    const h1 = extractHtmlSignal(html, "h1");
    const bits = [
      `${normalized} (~${charCount} chars)`,
      title ? `title="${title}"` : null,
      h1 ? `h1="${h1}"` : null,
    ].filter(Boolean);
    const hit: ExistingUiDelivery = {
      primaryPath: normalized,
      charCount,
      title,
      h1,
      snapshotLine: bits.join(" · "),
    };
    const hitIsIndex = /(^|\/)index\.html?$/i.test(normalized);
    const bestIsIndex = best ? /(^|\/)index\.html?$/i.test(best.primaryPath) : false;
    if (!best) best = hit;
    else if (hitIsIndex && !bestIsIndex) best = hit;
    else if (hitIsIndex === bestIsIndex && charCount > best.charCount) best = hit;
  };
  for (const c of candidates) tryPath(c);
  try {
    for (const name of fs.readdirSync(root)) {
      if (name.startsWith(".") || name === "node_modules") continue;
      const dirAbs = path.join(root, name);
      try {
        if (!fs.statSync(dirAbs).isDirectory()) continue;
      } catch {
        continue;
      }
      tryPath(`${name}/index.html`);
      tryPath(`${name}/index.htm`);
    }
  } catch {
    /* ignore */
  }
  if (best) return best;
  try {
    for (const name of fs.readdirSync(root)) {
      if (!/\.html?$/i.test(name) || name.startsWith(".")) continue;
      tryPath(name);
    }
  } catch {
    /* ignore */
  }
  return best;
}

/**
 * Root HTML entry even when it is too small for the substantial-UI honesty scan.
 * Mechanical identity only: the file is already on disk.
 */
export function identifyWorkdirHtmlEntry(projectRoot: string): string | null {
  const substantial = scanExistingUiDelivery(projectRoot);
  if (substantial?.primaryPath) return substantial.primaryPath;
  const root = path.resolve(String(projectRoot || ""));
  if (!root || !fs.existsSync(root)) return null;
  const tryRel = (rel: string): string | null => {
    const abs = path.resolve(root, rel);
    const within = path.relative(root, abs);
    if (!within || within.startsWith("..") || path.isAbsolute(within)) return null;
    try {
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
      return rel.replace(/\\/g, "/");
    } catch {
      return null;
    }
  };
  for (const name of ["index.html", "index.htm", "app.html", "main.html"]) {
    const hit = tryRel(name);
    if (hit) return hit;
  }
  try {
    for (const name of fs.readdirSync(root)) {
      if (!/\.html?$/i.test(name) || name.startsWith(".")) continue;
      if (isScratchUiPath(name)) continue;
      const hit = tryRel(name);
      if (hit) return hit;
    }
  } catch {
    /* ignore */
  }
  return null;
}

export interface IdentifiedArtifactSnapshot {
  path: string;
  sha256: string;
  charCount: number;
  lineCount: number;
  body: string;
  truncated: boolean;
}

/** Host-read of an already identified project file (not a search). */
export function readIdentifiedArtifactSnapshot(
  projectRoot: string,
  relPath: string,
  maxChars = 64_000,
): IdentifiedArtifactSnapshot | null {
  const root = path.resolve(String(projectRoot || ""));
  const rel = String(relPath || "").replace(/\\/g, "/").replace(/^\.\//, "").trim();
  if (!root || !rel || rel.includes("\0")) return null;
  const abs = path.resolve(root, rel);
  const within = path.relative(root, abs);
  if (!within || within.startsWith("..") || path.isAbsolute(within)) return null;
  let raw = "";
  try {
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
    if (fs.statSync(abs).size > 1_500_000) return null;
    raw = fs.readFileSync(abs, "utf8");
  } catch {
    return null;
  }
  if (raw.includes("\0")) return null;
  const cap = Math.max(8_000, Math.min(120_000, maxChars));
  const truncated = raw.length > cap;
  const body = truncated
    ? `${raw.slice(0, Math.floor(cap * 0.7))}\n\n… host snapshot middle elided …\n\n${raw.slice(-(cap - Math.floor(cap * 0.7) - 40))}`
    : raw;
  const lineCount = raw.split(/\r?\n/).length;
  return {
    path: rel,
    sha256: crypto.createHash("sha256").update(raw).digest("hex"),
    charCount: raw.length,
    lineCount,
    body,
    truncated,
  };
}

export function identifiedArtifactConstraint(info: IdentifiedArtifactSnapshot): string {
  return [
    "## IDENTIFIED ARTIFACT ON DISK (host snapshot — not a new user ask)",
    `Path: ${info.path}`,
    `sha256: ${info.sha256} · ${info.charCount} chars · ${info.lineCount} lines` +
      (info.truncated ? " · truncated for prompt budget; edit this path anyway" : ""),
    "This is the file to change or answer from. Call edit_file (or answer) using this path.",
    "Do not list_files or search_files to rediscover it.",
    "-----",
    info.body,
    "-----",
  ].join("\n");
}

/**
 * When workdir already has a real UI and the user did not ask for a fresh build,
 * treat open-UI / transform asks as revision — plan from what is on disk.
 */
export function enforceExistingProjectRevisionHonesty(opts: {
  flags: {
    openUi: boolean;
    freshBuild: boolean;
    revision: boolean;
    previewOnly?: boolean;
    answerOnly?: boolean;
    visionQa?: boolean;
  };
  kind: string;
  hasExistingUi: boolean;
  task: string;
}): { flags: typeof opts.flags; kind: string; forced: boolean } {
  const flags = { ...opts.flags };
  let kind = opts.kind;
  if (!opts.hasExistingUi || flags.freshBuild) {
    return { flags, kind, forced: false };
  }
  if (flags.previewOnly || flags.answerOnly || flags.visionQa) {
    return { flags, kind, forced: false };
  }
  const task = String(opts.task || "");
  const shouldForce =
    flags.openUi ||
    flags.revision ||
    isRevisionAsk(task) ||
    isExistingSiteTransformAsk(task) ||
    isOpenUiAsk(task);
  if (!shouldForce) return { flags, kind, forced: false };
  flags.revision = true;
  flags.freshBuild = false;
  if (kind === "compose" || kind === "open_ui" || kind === "fresh_build" || kind === "other") {
    kind = "revision";
  }
  return { flags, kind, forced: true };
}

/** Injected when a substantial page already exists — plan from what is. */
export function existingProjectWhatIsConstraint(info: ExistingUiDelivery): string {
  return [
    "## WHAT IS (on-disk before this run)",
    `Primary delivery: ${info.snapshotLine}`,
    "Evaluate this existing project before you plan or write.",
    "Todos must say what you KEEP from it (subject, brand, real copy, structure worth keeping)",
    "and what you CHANGE for THIS ask.",
    "Do not invent a new product/subject that abandons the page's content unless the user",
    "explicitly asked to replace the content.",
    "Prefer edit_file for polish; for a visual treatment, rewrite only as needed while",
    "carrying forward the living identity and copy.",
  ].join("\n");
}

/**
 * Ask subject already delivered on disk (e.g. rabbits.html from a prior run).
 * Stops verify_ui / micro-edit / run_command token theater.
 */
export function askAlreadyOnDiskConstraint(task: string, paths: string[]): string {
  const listed = paths.slice(0, 6).join(", ") || "(html on disk)";
  return [
    "## ASK ALREADY ON DISK",
    `This ask's subject is already present in: ${listed}.`,
    "Do NOT thrash: repeated verify_ui, run_command scripts, git init theater, or micro-edits.",
    "verify_ui is a headless screenshot capture (hidden window) — not a browser you control.",
    "Pick ONE meaningful improvement for THIS ask, edit_file once, verify_ui once, then finish —",
    "or finish now with an honest assessment if the delivery already satisfies the ask.",
  ].join("\n");
}

/**
 * Ask is a surgical delta on an existing page (add fold/scroll/motion) —
 * not a greenfield redesign. Prefer research → idea → edit_file.
 */
export function isDeltaRevisionAsk(task: string): boolean {
  const t = String(task ?? "").toLowerCase().trim();
  if (!t) return false;
  if (/\b(from\s+scratch|start\s+over|new\s+(page|site|file)|rebuild\s+everything)\b/.test(t)) {
    return false;
  }
  const wantsMotion =
    /\b(fold|unfold|scroll|parallax|pin|sticky|reveal|stagger|morph|transition)\b/.test(
      t,
    ) || /\b(as\s+we\s+scroll|on\s+scroll|while\s+scroll|scroll\s+to\s+next)\b/.test(t);
  const improve =
    /\b(improve|impress|impressive|add|fix|polish|refine|enhance|make\s+it)\b/.test(t);
  return wantsMotion && improve;
}

/** HTML shows the asked interaction (fold / scroll-linked section change). */
export function htmlAddressesAskDelta(html: string, task: string): boolean {
  const h = String(html || "");
  const t = String(task || "").toLowerCase();
  if (!h.trim()) return false;
  const scrollLinked =
    /\b(scroll|IntersectionObserver|scrollY|pageYOffset|scroll-timeline|ScrollTrigger|onscroll|addEventListener\s*\(\s*['\"]scroll)\b/i.test(
      h,
    );
  const foldish =
    /\b(fold|unfold|origami|clip-path|rotateX|rotateY|perspective|matrix3d|section.+transform|transformOrigin)\b/i.test(
      h,
    );
  if (/\bfold\b/.test(t)) return scrollLinked && foldish;
  if (/\b(scroll|parallax|spline)\b/.test(t)) {
    return (
      scrollLinked &&
      /\b(transform|parallax|pin|sticky|timeline|gsap|anime|requestAnimationFrame)\b/i.test(h)
    );
  }
  return scrollLinked || foldish;
}

export function isOpenUiAsk(task: string): boolean {
  const t = String(task ?? "").toLowerCase();
  if (!t.trim()) return false;
  return (
    /\b(impress|showcase|landing\s*page|frontend\s*(dev|skill|craft)|data-dense|instrument\s*ui)\b/.test(
      t,
    ) ||
    /\b(make|build|design|create)\b[\s\S]{0,80}\b(html|ui|page|interface|dashboard|website|site|webgl)\b/.test(
      t,
    ) ||
    /\b(website|web\s*page|webgl)\b[\s\S]{0,60}\b(showcase|interactive|full\s*of)\b/.test(t) ||
    /\b(showcase|interactive)\b[\s\S]{0,60}\b(website|webgl|web\s*page)\b/.test(t) ||
    /\b(improve|overhaul|redesign)\b[\s\S]{0,60}\b(design|ui|look|generic|html|page)\b/.test(t) ||
    /\b10x\b/.test(t) ||
    isNamedHtmlDeliveryAsk(task)
  );
}

/**
 * Named HTML file as the deliverable ("Single file tisat.html: …", "foo.html: …").
 * Mechanical honesty — these asks require a real write this run even without make/build verbs.
 */
export function isNamedHtmlDeliveryAsk(task: string): boolean {
  const t = String(task ?? "").toLowerCase().trim();
  if (!t) return false;
  if (/\bsingle[\s-]+file\b/.test(t) && /\.html?\b/.test(t)) return true;
  if (/^[\w./\\-]+\.html?\s*[:—\-–]/.test(t)) return true;
  if (/\b(write|deliver|save|output)\b[\s\S]{0,48}\b[\w./\\-]+\.html?\b/.test(t)) return true;
  return false;
}

// Recognize requests for a separate artifact even with spelling errors. Distinguish a new project
// from a revision.
export function isFreshBuildAsk(task: string): boolean {
  const t = String(task ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  if (!t) return false;
  return (
    /\bnew\s+file\b/.test(t) ||
    /\b(from\s+scratch|start\s+over|scratch\s+build)\b/.test(t) ||
    /\bnothing\s+continued\s+from\s+existing\b/.test(t) ||
    /\b(do\s+not|don't|dont)\s+(continue|reuse|extend|edit)\b[\s\S]{0,40}\b(existing|old|current)\b/.test(
      t,
    ) ||
    /\b(not|no)\s+(continued|continuing)\s+from\b/.test(t) ||
    /\bignore\s+(the\s+)?(existing|current)\s+(files?|dir|directory|index)\b/.test(t) ||
    /\breplace\s+(the\s+)?(existing|current)\b/.test(t) ||
    // Named fresh artifact: new / brand-new / separate (and the measured misspelling "seperate") /
    // standalone / another <site|page|file|project>. Up to two qualifier words are allowed
    // ("new seperate site", "brand-new landing page"), never a version/iteration noun.
    /\b(?:brand[\s-]?new|new|separate|seperate|standalone|another)\s+(?!version\b|iteration\b|take\b|pass\b|draft\b|revision\b)(?:[\w'/-]+\s+){0,2}(?:site|web\s*site|webpage|web\s*page|page|file|project)\b/.test(
      t,
    ) ||
    // "start fresh", "from a blank page" — a greenfield surface, not an edit of what exists.
    /\bstart(?:ing)?\s+(?:over\s+)?fresh\b/.test(t) ||
    /\bfrom\s+(?:a\s+)?(?:blank|empty|clean)\s+(?:page|slate|canvas|file|dir|directory|folder)\b/.test(
      t,
    ) ||
    // The existing delivery is explicitly to be left alone while the new artifact is built.
    /\b(?:leave|keep)\b[\s\S]{0,40}\b(?:existing|old|current|previous|[\w./\\-]+\.html?)\b[\s\S]{0,20}\b(?:untouched|intact|as\s+is|alone|where\s+it\s+is)\b/.test(
      t,
    ) ||
    /\b(?:do\s+not|don't|dont|never)\s+(?:touch|edit|modify|change|alter|overwrite)\b[\s\S]{0,40}\b(?:existing|old|current|previous|[\w./\\-]+\.html?)\b/.test(
      t,
    ) ||
    /\bwithout\s+(?:touching|editing|modifying|changing|altering|overwriting)\b[\s\S]{0,40}\b(?:existing|old|current|previous|[\w./\\-]+\.html?)\b/.test(
      t,
    ) ||
    // From-scratch creation ask that names a deliverable without using the word "new":
    // "make a single file index html with great and extremely impressive webdesign..." (owner
    // run 2026-12-14 17:32, the same prompt family as the Vitrea runs). In a workspace that
    // already held index.html the old classifier called this a revision, served the prior page
    // as the anchor, and the next generation inherited the previous layout. "Make it better",
    // "redesign / improve / update / make a better version" stay revisions via the negative guard.
    (/\b(?:make|build|create|write|design|code|produce)\b[\s\S]{0,60}\b(?:a|an|one|single[\s-]?file|one[\s-]?file)\b[\s\S]{0,80}\b(?:index(?:\s*\.\s*|\s+)html|html\s+(?:page|file)|landing\s+page|web\s*page|webpage|website|web\s*site|site|portfolio|showcase(?:\s+page)?)\b/.test(
      t,
    ) &&
      !/\b(?:better|improve|improved|redesign|redesigned|update|updated|revise|polish|fix|tweak|change|modify|existing|current|continue|again|more\s+original|new\s+version|version|iteration|v2|makeover|refresh)\b/.test(
        t,
      ))
  );
}

/** BUILD run from an approved .clasp/plans file — must follow work breakdown step-by-step. */
export function isPlanBuildAsk(task: string): boolean {
  const t = String(task ?? "").toLowerCase().trim();
  if (!t) return false;
  return (
    /\bbuild the approved plan\b/.test(t) ||
    /\bfollowing the work breakdown\b/.test(t) ||
    /\bwithout re-?planning\b/.test(t) ||
    /\.clasp\/plans\/plan_/i.test(t)
  );
}

/** True when todo step-scope + per-step verify must be enforced. */
export function requiresStepScopedBuild(ev: DeliveryEvidence): boolean {
  return false;
}

/** Finish must mutate the workspace — noWorkspaceChange is not allowed. */
export function requiresWorkspaceDelivery(ev: DeliveryEvidence): boolean {
  // Ingest/digest asks deliver capsules via memory tools — not workspace HTML.
  if (isIngestAsk(ev.taskText || "")) return false;
  return !!(
    ev.attachmentComposeAsk ||
    ev.cloneFromReference ||
    ev.freshBuildAsk ||
    ev.openUiAsk ||
    ev.openUiWithoutBaseline ||
    ev.revisionAsk
  );
}

export function freshBuildAskConstraint(): string {
  return [
    "## FRESH BUILD — DO NOT REUSE THE WORKDIR",
    "The user asked for a NEW delivery (new file / not continued from existing dir files).",
    "Do NOT treat the current index.html (or other existing pages) as already done.",
    "On open UI: ground (memory/research) then invent original — then write_file a real new surface.",
    "Work from this brief's content, audience and purpose. Check that the result stands on its own even if the branding changes.",
    "finish with noWorkspaceChange after only list_files / read_file / open_preview is REJECTED.",
  ].join("\n");
}

export const WORKSPACE_DELIVERY_REQUIRED_MESSAGE =
  "finish not accepted yet: this ask requires delivering files this run " +
  "(make/showcase/WebGL/compose/fresh-build). You only read or previewed existing work — " +
  "that is lazy. write_file a new or fully rewritten page featuring the ask " +
  "(and clasp-attach-* when an image was attached), then verify_ui / open_preview, then finish. " +
  "noWorkspaceChange is not allowed for this task.";

export function revisionAskConstraint(): string {
  return [
    "## REVISION / FOLLOW-UP (judgment)",
    "Prior finish summaries and prior todo checklists are not proof this ask is done.",
    "Write a NEW short todo for THIS ask only — do not re-open and re-[x] the previous",
    "build's finished steps with verify theater.",
    "",
    "### Evaluate what is, then plan",
    "Honor ## WHAT IS when present. read_file the current delivery if you need more.",
    "Name in one line: subject/brand, palette, type, composition — then plan KEEP vs CHANGE.",
    "Apply the user ask ON TOP of that living identity and copy.",
    "Inventing a new product name / subject while discarding the page's content is thrash,",
    "not revision — unless the user asked to replace the content.",
    "Polish / enhance: prefer edit_file. Full rewrite only when the treatment truly requires it,",
    "and still carry forward the living identity and real copy.",
    "On the first real UI edit, CLASP automatically captures wide+narrow BEFORE pixels.",
    "Do not call verify_ui before that edit and do not add a no-op just to unlock it; after the final",
    "real edit, verify_ui returns the labelled BEFORE/AFTER pair for like-for-like judgment.",
    "",
    "Honor the USER ask: delta asks → fix that interaction; broader asks → change what actually fails.",
    "Implement each new step → verify_ui → [x] that step.",
    "After the steps: overall polish edit if needed, then finish with an honest assessment.",
  ].join("\n");
}

/**
 * copy-variated-style research → idea → surgical refine for motion/fold deltas.
 */
export function correctiveDeltaConstraint(): string {
  return [
    "## CORRECTIVE DELTA — RESEARCH → IDEA → SURGICAL EDIT (NOT 14 REDESIGNS)",
    "Keep the existing page composition. The ask is an interaction/motion delta.",
    "1) RESEARCH the technique (research_brief / web_search / browse a reference) — motion keywords,",
    "   scroll-linked fold/section transitions, implementation notes. Do this BEFORE rewriting.",
    "2) IDEA: name the approach in one short todo step (e.g. 'scroll-driven fold between hero→next').",
    "3) edit_file (preferred) the current index.html to add THAT behavior — keep brand, layout, sculpture.",
    "4) verify_ui the fold/scroll, then finish.",
    "FORBIDDEN: repeated full write_file redesigns of the whole page. That thrash is rejected.",
  ].join("\n");
}

/**
 * Multi-step UI / clone builds: one atomic todo at a time — not whole-plan theater.
 */
export function stepScopedBuildConstraint(): string {
  return [
    "## STEP-SCOPED BUILD — QUALITY PER STEP (ENFORCED)",
    "The todo / plan breakdown is a SEQUENCE. The todo tool REJECTS batch [x].",
    "Do NOT one-shot the whole plan into one write and then checkbox-theater the rest.",
    "Loop for each step:",
    "  A) Focus ONE open step (leave later steps unchecked).",
    "  B) THINK first: what does this step need to prove, and what must stay from the living page?",
    "     Then implement THAT step at real craft quality (not a stub heading or shell).",
    "  C) Only when you are happy with that step: verify_ui (visual proof of THIS step).",
    "  D) todo: mark ONLY that step [x], then advance — next step needs a NEW write/edit first.",
    "FORBIDDEN: one write_file of the whole app, then verify→[x]→verify→[x] with no new edits.",
    "FORBIDDEN: rushing an unexamined rewrite just to unlock the next checkbox.",
    "After all steps are honestly done: one OVERALL polish pass (edit_file where the composition",
    "still fails as a whole) → verify_ui → finish.",
    "verify_ui is not a ritual unlock after dumping stubs — skip shots until the step is ready.",
    "If finish is denied: fix the named craft/process criterion — do not micro-tweak theater;",
    "do not [x] remaining steps to look done; do not thrash redesigns.",
    "finish is rejected if todo [x] marks were not earned via verify_ui between steps.",
    "Architecture: follow the plan's files — do not collapse a multi-file plan into one HTML",
    "blob unless the plan (and user) explicitly chose single-file.",
  ].join("\n");
}

/** After verify_ui — unlock exactly one todo [x] only if this step wrote something. */
export function noteVerifyForStepMark(ev: DeliveryEvidence): void {
  if (!ev.writeSinceLastStepMark) {
    // One-shot dump + verify-only checkbox theater does not earn the next [x].
    ev.verifySinceLastStepMark = false;
    return;
  }
  ev.verifySinceLastStepMark = true;
}

/** After an accepted single-step todo [x]. */
export function noteTodoStepMarked(ev: DeliveryEvidence, newlyDone: number): void {
  if (newlyDone <= 0) return;
  ev.verifiedStepMarks = (ev.verifiedStepMarks || 0) + newlyDone;
  ev.verifySinceLastStepMark = false;
  ev.writeSinceLastStepMark = false;
}

export function noteTodoSnapshot(
  ev: DeliveryEvidence,
  done: number,
  total: number,
): void {
  ev.todoDone = Math.max(0, done | 0);
  ev.todoTotal = Math.max(0, total | 0);
}

/**
 * Finish gate: multi-step UI/plan builds cannot claim todo progress without
 * per-step verify marks.
 */
export function assessStepScopedTodoGate(
  ev: DeliveryEvidence,
  todoDone: number = ev.todoDone ?? 0,
  todoTotal: number = ev.todoTotal ?? 0,
): DeliveryGateResult {
  // Todo state is planning evidence, not proof. Criteria/evidence own finish.
  return { ok: true };
}

/** Injected when a post-deny write is still near-identical to the denied HTML. */
export function similarWriteProgressNudge(path: string, denyCount: number, lastReason?: string): string {
  return [
    `## WRITE DID NOT FIX THE DENIAL (${path}) — DENIAL ${denyCount}×`,
    steerFromDenial(lastReason || ""),
    "Do NOT finish yet. Do NOT dump another full-page template.",
    "Prefer edit_file on the current page for the named criterion, then verify_ui.",
  ].join("\n");
}

/**
 * Normalize UI for similarity — strip markup/CSS syntax so shared boilerplate
 * (`display:flex`, `margin:0`, tag soup) does not inflate char-bigram Dice.
 * Keeps words, hex, class-ish tokens that signal composition/copy.
 */
function normalizeUiSource(text: string): string {
  return String(text || "")
    .toLowerCase()
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    .replace(/[{}:;()\[\]"'`,.#]/g, " ")
    .replace(/[^a-z0-9_\s-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Dice coefficient on content word tokens — 1 = identical, 0 = unrelated. */
export function uiSimilarity(a: string, b: string): number {
  const x = normalizeUiSource(a);
  const y = normalizeUiSource(b);
  if (!x && !y) return 1;
  if (!x || !y) return 0;
  if (x === y) return 1;
  const words = (s: string): string[] =>
    s.split(/\s+/).filter((w) => w.length >= 2);
  const wx = words(x);
  const wy = words(y);
  if (wx.length < 8 || wy.length < 8) {
    // Tiny pages: fall back to full-string equality / crude overlap.
    if (x === y) return 1;
    const shorter = x.length <= y.length ? x : y;
    const longer = x.length <= y.length ? y : x;
    if (longer.includes(shorter) && shorter.length / longer.length >= 0.9) return 0.95;
    return 0;
  }
  const bag = (toks: string[]): Map<string, number> => {
    const m = new Map<string, number>();
    for (const t of toks) m.set(t, (m.get(t) || 0) + 1);
    return m;
  };
  const A = bag(wx);
  const B = bag(wy);
  let overlap = 0;
  for (const [g, n] of A) {
    const m = B.get(g);
    if (m) overlap += Math.min(n, m);
  }
  const total =
    [...A.values()].reduce((s, n) => s + n, 0) +
    [...B.values()].reduce((s, n) => s + n, 0);
  if (!total) return 0;
  return (2 * overlap) / total;
}

/** True when after is essentially the same delivery as before (lazy rewrite). */
export function isNearIdenticalUi(before: string, after: string): boolean {
  if (!String(before || "").trim()) return false; // new file — not a lazy revision
  return uiSimilarity(before, after) >= 0.82;
}

/**
 * Ask subject tokens that appear in after but not before — real content delta
 * even when shared CSS keeps Dice similarity high (e.g. new tab/section).
 */
export function htmlGainedAskContent(
  before: string,
  after: string,
  task: string,
): boolean {
  const terms = askContentTerms(task);
  if (!terms.length) return false;
  const b = normalizeUiSource(before);
  const a = normalizeUiSource(after);
  let gained = 0;
  for (const t of terms) {
    if (!b.includes(t) && a.includes(t)) gained += 1;
  }
  return gained >= 1;
}

const ASK_STOP = new Set([
  "about", "after", "again", "also", "same", "style", "styles", "current", "existing",
  "create", "making", "make", "page", "pages", "section", "sections", "site", "sites",
  "website", "using", "utilize", "utilizing", "with", "from", "that", "this", "them",
  "their", "there", "have", "been", "will", "into", "default", "theme", "light",
  "dark", "html", "index", "file", "files", "content", "function", "functions",
  "relation", "related", "please", "just", "like", "look", "looks", "very", "more",
  "little", "cool", "unique", "polish", "polished", "feel", "feeling", "build",
  "built", "new", "added", "add", "keep", "keeping", "should", "would", "could",
]);

/** Significant content tokens from the user ask. */
export function askContentTerms(task: string): string[] {
  const raw = String(task || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 4 && !ASK_STOP.has(w) && !/^\d+$/.test(w));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const w of raw) {
    if (seen.has(w)) continue;
    seen.add(w);
    out.push(w);
    if (out.length >= 12) break;
  }
  return out;
}

/**
 * Workspace proof the user ask landed — any written HTML carries ask terms in
 * path / title / h1 / body, or is a new substantial ask-named file.
 * Orthogonal to capsules/STANDARD: this is task evidence, not craft taste.
 */
export function askEvidenceOnDisk(
  task: string,
  htmlContents: Map<string, string>,
  uiWrites: string[] = [],
): boolean {
  const terms = askContentTerms(task);
  if (!terms.length) return false;
  const paths = new Set<string>([
    ...uiWrites.map((p) => String(p || "").replace(/\\/g, "/")),
    ...htmlContents.keys(),
  ]);
  for (const p of paths) {
    const base = p.replace(/^.*\//, "").toLowerCase();
    const stem = base.replace(/\.html?$/, "");
    const askNamed =
      stem.length >= 4 && terms.some((t) => stem.includes(t) || t.includes(stem));
    const html = htmlContents.get(p) || "";
    if (askNamed && html.trim().length >= 400) return true;
    if (askNamed && uiWrites.some((w) => w.replace(/\\/g, "/") === p) && html.trim().length >= 200) {
      return true;
    }
    if (!html || html.trim().length < 200) continue;
    const title = String(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "")
      .replace(/<[^>]+>/g, " ")
      .toLowerCase();
    const h1 = String(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || "")
      .replace(/<[^>]+>/g, " ")
      .toLowerCase();
    const norm = normalizeUiSource(html);
    const head = `${title} ${h1} ${base}`;
    if (terms.some((t) => head.includes(t))) return true;
    if (terms.some((t) => norm.includes(t)) && html.trim().length >= 400) return true;
  }
  return false;
}

/**
 * No ## STANDARD and no useful capsule peel — agentic loop + LLM own delivery.
 * Ask evidence + verify_ui are enough; do not invent EXPECTATIONS theater bars.
 */
export function isThinCraftContext(ev: DeliveryEvidence): boolean {
  return !ev.standardServed && !ev.capsuleGroundingDone;
}

/** Thin context + ask on disk → finish must not doom-loop on assessment/EXPECTATIONS theater. */
export function thinContextAllowsFinish(
  ev: DeliveryEvidence,
  htmlContents: Map<string, string> = new Map(),
): boolean {
  if (!isThinCraftContext(ev)) return false;
  return askEvidenceOnDisk(ev.taskText || "", htmlContents, ev.uiWrites || []);
}

/** Thrash-class finish denials that feed doom loops (not first-pass craft alone). */
export type FinishDenyFingerprint =
  | "near-identical"
  | "redesign-thrash"
  | "visual-regression"
  | "assessment"
  | "coverage"
  | "craft"
  | "help"
  | "other";

export function finishDenyFingerprint(reason: string): FinishDenyFingerprint {
  const r = String(reason || "");
  if (/visual-regression|before\/after visual|AFTER render does not prove/i.test(r)) {
    return "visual-regression";
  }
  if (/near-identical|Micro-tweaks|pre-run file/i.test(r)) return "near-identical";
  if (/full UI redesigns|that is thrash|full-page rewrite/i.test(r)) return "redesign-thrash";
  if (/QUALITY\/COMPLEXITY|assessment must|cite baseline|one-liner|post-delivery REVIEW/i.test(r)) {
    return "assessment";
  }
  if (/coverage gap|COVERAGE GAP/i.test(r)) return "coverage";
  if (/SEEK DEEPER HELP/i.test(r)) return "help";
  if (/stock UI theater|token-clone|rename-thrash|tells:/i.test(r)) return "craft";
  return "other";
}

export function isThrashDenyFingerprint(fp: FinishDenyFingerprint | string): boolean {
  return fp === "near-identical" || fp === "redesign-thrash";
}

export const FINISH_DENY_WARN_STREAK = 3;
export const FINISH_DENY_HARD_STREAK = 5;
export const FINISH_DENY_GLOBAL_CEILING = 5;

export interface TerminateRunDecision {
  stop: boolean;
  /** Prefer finished when ask evidence exists; else incomplete. */
  preferFinished: boolean;
  reason: string;
  warnOnly?: boolean;
}

/**
 * AutoGen-style OR termination: MaxFinishDenies | SameThrashFingerprint | AskEvidenceReady+thrash.
 * Stops spinning — does not invent craft bars when STANDARD/capsules are absent.
 */
export function shouldTerminateRun(
  ev: DeliveryEvidence,
  htmlContents: Map<string, string> = new Map(),
): TerminateRunDecision {
  const denies = ev.finishDenyCount || 0;
  const streak = ev.finishDenyFingerprintStreak || 0;
  const fp = String(ev.finishDenyFingerprint || "");
  const evidence = askEvidenceOnDisk(ev.taskText || "", htmlContents, ev.uiWrites || []);
  const thrash = isThrashDenyFingerprint(fp);

  // A repeated pixel regression is not polish debt. End the failed correction
  // loop as incomplete; never convert an existing file into a successful run.
  if (fp === "visual-regression" && streak >= FINISH_DENY_WARN_STREAK && streak < 4) {
    return {
      stop: false,
      preferFinished: false,
      warnOnly: true,
      reason:
        `Same visual regression remained after ${streak} independent finish audits. ` +
        "Use one bounded rollback/correction and re-verify; otherwise finish blocked.",
    };
  }
  if (fp === "visual-regression" && (streak >= 4 || denies >= FINISH_DENY_GLOBAL_CEILING)) {
    return {
      stop: true,
      preferFinished: false,
      reason:
        `Visual-recovery ceiling after ${denies} denial(s): before/after parity is still unverified, ` +
        "so the run is stopping incomplete instead of burning more tokens or shipping a regression.",
    };
  }

  if (streak >= FINISH_DENY_WARN_STREAK && streak < FINISH_DENY_HARD_STREAK && thrash) {
    return {
      stop: false,
      preferFinished: false,
      warnOnly: true,
      reason:
        `Same finish-deny class (${fp}) ${streak}× — change strategy once, or next identical deny hard-stops.`,
    };
  }

  if (
    (streak >= FINISH_DENY_HARD_STREAK && thrash) ||
    (denies >= FINISH_DENY_GLOBAL_CEILING && thrash) ||
    (denies >= FINISH_DENY_GLOBAL_CEILING && evidence && thrash)
  ) {
    return {
      stop: true,
      preferFinished: evidence,
      reason: evidence
        ? `Doom-loop ceiling after ${denies} denial(s) (${fp}×${streak}): ask evidence is on disk — finishing with polish debt rather than burning more tokens.`
        : `Doom-loop ceiling after ${denies} denial(s) (${fp}×${streak}): ask evidence still missing — stopping incomplete.`,
    };
  }

  if (denies >= FINISH_DENY_GLOBAL_CEILING && evidence && (thrash || fp === "assessment" || fp === "coverage")) {
    return {
      stop: true,
      preferFinished: true,
      reason:
        `Deny ceiling ${denies}: ask evidence on disk — accepting delivery with debt instead of thrash theater.`,
    };
  }

  if (denies >= FINISH_DENY_GLOBAL_CEILING + 2) {
    return {
      stop: true,
      // Unknown/honesty/research denials are not polish debt.  A file merely
      // existing on disk cannot convert an unmet proof obligation into
      // success; stop incomplete and keep the evidence for diagnosis.
      preferFinished: false,
      reason: `Hard deny ceiling ${denies}: stopping incomplete to end token burn; the unresolved gate is not waived.`,
    };
  }

  return { stop: false, preferFinished: false, reason: "" };
}

/**
 * Process/honesty denials (assessment, research, baseline review) — not craft
 * failures. These gates re-check their own evidence on the next finish; they
 * must never be converted into a forced visual rewrite merely because the UI
 * stayed the same while the missing process step was completed.
 * Must not push redesign thrash; agent should fix the process step only.
 */
export function isProceduralFinishDeny(reason: string): boolean {
  const r = String(reason || "");
  return (
    /Call finish again with the `assessment`/i.test(r) ||
    /assessment field addressing the bar/i.test(r) ||
    /assessment must address QUALITY\/COMPLEXITY/i.test(r) ||
    /assessment must name what the post-delivery REVIEW/i.test(r) ||
    /assessment must address the quality\/complexity bar/i.test(r) ||
    /cite baseline samples when EXPECTATIONS/i.test(r) ||
    /not theater or a one-liner/i.test(r) ||
    /EXPECTATIONS is served but no ## STANDARD/i.test(r) ||
    /baseline review reads are too shallow/i.test(r) ||
    /post-delivery QUALITY REVIEW/i.test(r) ||
    /opened the baseline, but only as a pre-write/i.test(r) ||
    /must REVIEW the delivery against the baseline/i.test(r) ||
    /PROCESS step is still missing/i.test(r) ||
    /verify_ui coverage gap/i.test(r) ||
    /you claimed research happened, but this run never called/i.test(r) ||
    /deep research is required for this run/i.test(r) ||
    /deep_research (?:ran|remained)[\s\S]{0,120}insufficient/i.test(r) ||
    /explicitly required research_walk/i.test(r) ||
    /research_walk (?:completed|remained)[\s\S]{0,140}insufficient/i.test(r) ||
    /research is required for this run \((?:eager stance|user asked to research)\)/i.test(r) ||
    /research_brief only fetched 1 page/i.test(r)
  );
}

/** Deny that only says "you did not change enough" — must NOT replace the craft snapshot. */
export function isPostDenyProgressDeny(reason: string): boolean {
  const r = String(reason || "");
  return (
    /still near-identical to the denied delivery/i.test(r) ||
    /is unchanged and the PROCESS step is still missing/i.test(r) ||
    /still lacks the ASKED delta/i.test(r) ||
    /Micro-tweaks \(color, spacing, copy, rename\) do NOT count/i.test(r)
  );
}

/**
 * Snapshot UI at finish denial so the next attempt must actually change.
 * Procedural / progress-only denials do NOT overwrite the craft snapshot —
 * otherwise consecutive finishes compare after-vs-after (broken loop).
 */
export function noteFinishDenied(
  ev: DeliveryEvidence,
  htmlContents: Map<string, string>,
  reason: string,
): void {
  ev.finishDenyCount = (ev.finishDenyCount || 0) + 1;
  ev.openUiResearchCallsSinceDeny = 0;
  ev.openUiResearchToolsSinceDeny = [];
  const cleaned = String(reason || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 600);
  ev.lastFinishDenyReason = cleaned;
  const fp = finishDenyFingerprint(cleaned);
  if (fp === ev.finishDenyFingerprint) {
    ev.finishDenyFingerprintStreak = (ev.finishDenyFingerprintStreak || 0) + 1;
  } else {
    ev.finishDenyFingerprint = fp;
    ev.finishDenyFingerprintStreak = 1;
    ev.finishDenyWarned = false;
  }
  const procedural = isProceduralFinishDeny(cleaned);
  const progressOnly = isPostDenyProgressDeny(cleaned);
  ev.lastFinishDenyProcedural = procedural;
  ev.helpAfterLastDeny = false;
  // Keep the denied craft baseline frozen through process/progress denials.
  if (procedural || progressOnly) return;
  const snap = new Map<string, string>();
  for (const [p, body] of htmlContents) {
    if (typeof body === "string" && body.length) snap.set(p, body);
  }
  if (snap.size) ev.uiAtLastFinishDeny = snap;
}

/**
 * Authoritative UI bodies from disk for finish gates.
 * In-memory maps go stale when tool args omit/truncate content or edits miss the map.
 */
export function loadUiContentsFromDisk(
  projectRoot: string,
  relPaths: Iterable<string>,
  fallback: Map<string, string> = new Map(),
): Map<string, string> {
  const root = path.resolve(projectRoot);
  const out = new Map<string, string>();
  for (const [p, body] of fallback) {
    if (typeof body === "string" && body.length) out.set(p, body);
  }
  for (const raw of relPaths) {
    const rel = String(raw || "")
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .trim();
    if (!rel || (!isUiDeliveryPath(rel) && !isUiScriptDeliveryPath(rel))) continue;
    try {
      const abs = path.resolve(root, rel);
      if (!abs.startsWith(root)) continue;
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
      out.set(rel, fs.readFileSync(abs, "utf8"));
    } catch {
      // keep fallback
    }
  }
  return out;
}

/**
 * Bounded pre-run snapshot of a living UI project for revision parity review.
 * This is evidence capture only: the craft brain decides which features and
 * identity matter. Root entry files plus source modules are preferred; build,
 * dependency, and VCS trees are never traversed.
 */
export function snapshotExistingUiProject(
  projectRoot: string,
  opts: { maxFiles?: number; maxTotalChars?: number } = {},
): Map<string, string> {
  const root = path.resolve(String(projectRoot || ""));
  const maxFiles = Math.max(1, Math.min(40, opts.maxFiles ?? 20));
  const maxTotalChars = Math.max(4_000, Math.min(240_000, opts.maxTotalChars ?? 120_000));
  const out = new Map<string, string>();
  let used = 0;
  const skippedDirs = new Set([
    "node_modules",
    "dist",
    "build",
    ".git",
    ".clasp",
    "coverage",
    ".next",
    ".nuxt",
  ]);

  const add = (abs: string): void => {
    if (out.size >= maxFiles || used >= maxTotalChars) return;
    const relNative = path.relative(root, abs);
    if (!relNative || relNative.startsWith("..") || path.isAbsolute(relNative)) return;
    const rel = relNative.replace(/\\/g, "/");
    if (!isUiDeliveryPath(rel) && !isUiScriptDeliveryPath(rel)) return;
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size > 500_000) return;
      const body = fs.readFileSync(abs, "utf8");
      const room = maxTotalChars - used;
      if (room <= 0) return;
      const kept = body.length <= room ? body : body.slice(0, room);
      out.set(rel, kept);
      used += kept.length;
    } catch {
      /* optional parity evidence */
    }
  };

  for (const name of ["index.html", "index.htm", "app.html", "main.html"]) {
    add(path.join(root, name));
  }

  const walk = (dir: string, depth: number): void => {
    if (depth > 5 || out.size >= maxFiles || used >= maxTotalChars) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => {
      const priority = (name: string): number =>
        /^(app|main|index|page|layout|route|telemetry|service)/i.test(name) ? 0 : 1;
      return priority(a.name) - priority(b.name) || a.name.localeCompare(b.name);
    });
    for (const entry of entries) {
      if (out.size >= maxFiles || used >= maxTotalChars) break;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skippedDirs.has(entry.name.toLowerCase())) walk(abs, depth + 1);
      } else if (entry.isFile()) {
        add(abs);
      }
    }
  };

  for (const dirName of ["src", "app", "pages", "components"]) {
    const dir = path.join(root, dirName);
    if (fs.existsSync(dir)) walk(dir, 0);
  }
  return out;
}

/** Tools / reads that count as seeking deeper help after a finish denial. */
export const POST_DENY_HELP_TOOLS = new Set([
  "web_search",
  "research_brief",
  "research_walk",
  "browse_page",
  "fetch_url",
  "research_query",
  "baseline_read",
  "baseline_list",
  "verify_ui",
  "memory_read",
]);

/**
 * Mark that the agent sought deeper help after the latest finish denial.
 * read_file of plans / attachments / denied UI also counts (pass tool + path).
 */
export function noteHelpAfterDeny(
  ev: DeliveryEvidence,
  toolName: string,
  pathOrUrl?: string,
): void {
  if (!ev.finishDenyCount || ev.helpAfterLastDeny) return;
  const tool = String(toolName || "");
  if (POST_DENY_HELP_TOOLS.has(tool)) {
    ev.helpAfterLastDeny = true;
    return;
  }
  if (tool !== "read_file") return;
  const p = String(pathOrUrl || "")
    .replace(/\\/g, "/")
    .toLowerCase();
  if (!p) return;
  if (
    p.includes(".clasp/plans") ||
    /clasp-attach/i.test(p) ||
    /\.(html?|css|scss|jsx|tsx)$/i.test(p) ||
    /plan/i.test(p)
  ) {
    ev.helpAfterLastDeny = true;
  }
}

/**
 * After finish denial: refuse another finish until deeper help was sought
 * (not just another write + finish).
 * Soften after repeated denials: require help on deny 1–2, then every other deny
 * so progress+verify can land without a 39-deny spiral.
 */
export function assessPostDenyHelpGate(
  ev: DeliveryEvidence,
  htmlContents: Map<string, string> = new Map(),
): DeliveryGateResult {
  if (!ev.finishDenyCount) return { ok: true };
  if (
    !ev.openUiAsk &&
    !ev.cloneFromReference &&
    !ev.attachmentComposeAsk &&
    !ev.revisionAsk &&
    !ev.freshBuildAsk
  ) {
    return { ok: true };
  }
  // Process/evidence denials are re-evaluated by their own finish gate. Do not
  // layer a generic "seek deeper help + rewrite" ritual on top: an assessment
  // can be fixed in the next finish call, and a research/baseline tool call is
  // already required (and recorded) by the original gate.
  if (ev.lastFinishDenyProcedural || isProceduralFinishDeny(ev.lastFinishDenyReason || "")) {
    return { ok: true };
  }
  if (ev.helpAfterLastDeny) return { ok: true };
  // Collapse thrash ritual: ask already on disk — don't ping-pong help/research.
  // Keep real baseline review when ## STANDARD is served (not skipped here for craft).
  const evidence = askEvidenceOnDisk(ev.taskText || "", htmlContents, ev.uiWrites || []);
  const fp = String(ev.finishDenyFingerprint || "");
  if (
    evidence &&
    (isThrashDenyFingerprint(fp) || thinContextAllowsFinish(ev, htmlContents))
  ) {
    return { ok: true };
  }
  const n = ev.finishDenyCount;
  // After 2 denials, only enforce help on odd counts (3,5,7…) — even counts may finish
  // if structural progress gate already passed.
  if (n >= 3 && n % 2 === 0) return { ok: true };
  return {
    ok: false,
    message:
      `finish not accepted yet: after ${ev.finishDenyCount} finish denial(s), ` +
      "you must SEEK DEEPER HELP before finishing again — do not batch the remaining todo " +
      "or micro-tweak blind. Do at least one of: " +
      "read_file the plan / attachment / current UI; research_brief or web_search for the " +
      "failing technique; baseline_read a quality sample (after write); verify_ui after a real fix. " +
      "Then rewrite the FAILING STEP structurally (or surgically for delta asks), verify_ui, and finish. " +
      "Keep other todos open until that step is actually solid.\n" +
      `Last denial: ${ev.lastFinishDenyReason || "(see prior finish output)"}`,
  };
}

/**
 * Stricter than revision near-identical: after an explicit finish denial,
 * reject micro-tweaks and small byte-delta theater on large files.
 * Softened for substantial rewrites (sim < 0.7) so progress is not punished.
 */
export function isLazyPostDenyRewrite(before: string, after: string): boolean {
  if (!String(before || "").trim()) return false;
  const sim = uiSimilarity(before, after);
  // Real structural rewrite — not lazy.
  if (sim < 0.7) return false;
  if (sim >= 0.9) return true;
  if (isNearIdenticalUi(before, after)) return true;
  const b = normalizeUiSource(before);
  const a = normalizeUiSource(after);
  const maxLen = Math.max(b.length, a.length, 1);
  const lenDelta = Math.abs(b.length - a.length);
  // ~50–400 byte edits on a 20k page look "different" in a diff but are not a rewrite.
  if (lenDelta / maxLen < 0.05 && sim >= 0.78) return true;
  return false;
}

/**
 * After finish was denied, refuse another finish if UI is still near-identical
 * to the denied snapshot (micro-tweak theater).
 * Delta revision exception: if the asked fold/scroll feature landed, similarity OK.
 */
export function assessPostDenyProgressGate(
  ev: DeliveryEvidence,
  htmlContents: Map<string, string> = new Map(),
): DeliveryGateResult {
  if (!ev.finishDenyCount || !ev.uiAtLastFinishDeny?.size) return { ok: true };
  if (
    !ev.openUiAsk &&
    !ev.cloneFromReference &&
    !ev.attachmentComposeAsk &&
    !ev.revisionAsk &&
    !ev.freshBuildAsk
  ) {
    return { ok: true };
  }
  // Multi-path: rabbits.html (or any ask-named delivery) satisfies the ask —
  // secondary near-identical index.html must not doom the run.
  if (askEvidenceOnDisk(ev.taskText || "", htmlContents, ev.uiWrites || [])) {
    return { ok: true };
  }
  const task = ev.taskText || "";
  const delta = isDeltaRevisionAsk(task);
  const lazy: string[] = [];
  for (const [p, before] of ev.uiAtLastFinishDeny) {
    const after = htmlContents.get(p);
    if (after == null) continue;
    if (delta && htmlAddressesAskDelta(after, task)) continue;
    if (isLazyPostDenyRewrite(before, after)) lazy.push(p);
  }
  if (!lazy.length) return { ok: true };
  if (delta) {
    return {
      ok: false,
      message:
        `finish not accepted yet: after ${ev.finishDenyCount} denial(s), ` +
        `${lazy.join(", ")} still lacks the ASKED delta (fold/scroll interaction). ` +
        "Stop full-page redesigns. research_brief the technique, then edit_file the current page " +
        "to add scroll-linked fold/section open — keep the existing composition.\n" +
        `Last denial: ${ev.lastFinishDenyReason || "(see prior finish output)"}`,
    };
  }
  // Procedural denials (assessment / baseline / coverage process): do NOT demand a
  // page rewrite — that creates endless edit→verify→finish token burn.
  if (ev.lastFinishDenyProcedural || isProceduralFinishDeny(ev.lastFinishDenyReason || "")) {
    return { ok: true };
  }
  return {
    ok: false,
    message:
      `finish not accepted yet: after ${ev.finishDenyCount} finish denial(s), ` +
      `${lazy.join(", ")} is still near-identical to the denied delivery. ` +
      "Micro-tweaks (color, spacing, copy, rename) do NOT count. " +
      `${steerFromDenial(ev.lastFinishDenyReason || "")} ` +
      "verify_ui after a real fix, then finish.\n" +
      `Last denial: ${ev.lastFinishDenyReason || "(see prior finish output)"}`,
  };
}

/**
 * Brain-facing steering from a finish denial — name the criterion, not a redesign ritual.
 * Rigid "rewrite STRUCTURE" pushes template thrash; the model must judge the fix.
 */
export function renameThrashRecoveryGuidance(tells: string): string {
  const named = String(tells || "stock/composition mismatch")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 320);
  return [
    `Failing tells: ${named}.`,
    "Before editing, form a recovery contract: (1) lock the user-requested subject/content to preserve; " +
      "(2) name the actual hierarchy/composition behavior that must change; " +
      "(3) name the screenshot or structural evidence that will prove it changed.",
    "A new title, brand, color, or copy on the same DOM/layout skeleton is rename thrash, not recovery.",
    "Prefer a surgical edit when it can alter the named behavior. One full-page rewrite is allowed only when the " +
      "composition itself is the failure; preserve the ask and verify the result before finishing.",
  ].join(" ");
}

export function steerFromDenial(reason: string): string {
  const r = String(reason || "").replace(/\s+/g, " ").trim();
  if (!r) {
    return "Re-read the last finish denial. Name the failing criterion. Fix ONLY that with judgment.";
  }
  if (isProceduralFinishDeny(r)) {
    return (
      "PROCESS gap (not craft): complete assessment and/or post-write baseline deep samples. " +
      "KEEP the current design — do not write_file a new skin."
    );
  }
  const tells = r.match(/tells:\s*([^).]+)/i);
  if (tells?.[1]) {
    const tellBlob = tells[1].trim();
    const stockComposition =
      /stock-ai|saas-hero|token-clone|rename-thrash|hollow|generic-dark|showcase/i.test(
        tellBlob,
      );
    if (stockComposition) {
      return renameThrashRecoveryGuidance(tellBlob);
    }
    return (
      `Failing tells: ${tellBlob}. ` +
      "Judge the smallest honest fix for THIS ask (usually edit_file on the current page). " +
      "Renaming the same skeleton is not a fix — address the named tells."
    );
  }
  if (/product identity|corpus product|brand names/i.test(r)) {
    return (
      "Content/identity clone: invent a new subject/name/copy from the USER ask only — " +
      "edit those strings; do not republish baseline products or swap to another stock brand."
    );
  }
  if (/near-identical|Micro-tweaks/i.test(r)) {
    return (
      "Progress gap vs last craft denial: the page did not address that denial. " +
      "Re-read Last denial below — fix THAT criterion. Prefer edit_file. " +
      "Full redesign only if that criterion requires a different composition."
    );
  }
  if (/token-clone|import.*baseline|fonts\/hex/i.test(r)) {
    return (
      "Import/clone: change type/palette/classes away from sampled tokens — " +
      "keep layout intent if the ask still fits; invent original tokens."
    );
  }
  // Generic craft deny — still criterion-first, no STRUCTURE ritual.
  const short = r.replace(/^finish not accepted yet:\s*/i, "").slice(0, 280);
  return (
    `Denial criterion: ${short} ` +
    "Judge the smallest honest fix (usually edit_file). " +
    "Do not thrash a whole new template or rename the same skeleton."
  );
}

/** Injected into the loop after a corrective finish denial. */
export function finishDeniedProgressNudge(reason: string, denyCount: number, taskText?: string): string {
  const steer = steerFromDenial(reason);
  const ask = String(taskText || "").replace(/\s+/g, " ").trim().slice(0, 280);
  const askLock = ask
    ? [
        "## USER ASK LOCK (do not abandon)",
        ask,
        "Keep the same subject/direction unless the denial requires a composition fix — inventing a new theme is thrash.",
        "",
      ]
    : [];
  const thinkFirst = [
    "## THINK FIRST (do not rush)",
    "Before any tool: reason carefully about WHY finish was denied and WHAT evidence still missing.",
    "Prefer a deliberate plan (1–3 concrete steps) over another quick write_file / finish thrash.",
    "Speed is for Q&A — builds need secured materials and an honest fix.",
    "",
  ];
  if (isProceduralFinishDeny(reason)) {
    return [
      `## FINISH DENIED (${denyCount}×) — PROCESS STEP (KEEP THIS DESIGN)`,
      ...askLock,
      ...thinkFirst,
      steer,
      "Then verify_ui if needed and finish. Do NOT write_file a whole new skin.",
      "",
      String(reason || "").slice(0, 900),
    ].join("\n");
  }
  return [
    `## FINISH DENIED (${denyCount}×) — FIX THE NAMED CRITERION (JUDGMENT, NOT A REDESIGN RITUAL)`,
    ...askLock,
    ...thinkFirst,
    steer,
    "There is no required redesign checklist. Use your judgment for the ask + denial.",
    isCraftTasteDenyReason(reason)
      ? "Stock/composition denials need a real composition change — not rename thrash. One full-page rewrite is OK if needed; then verify_ui and finish."
      : "Prefer edit_file on the current delivery. verify_ui after a real fix, then finish.",
    "Forbidden: same composition with a new title (rename thrash).",
    "",
    String(reason || "").slice(0, 900),
  ].join("\n");
}

/**
 * Delta asks must ship the asked interaction — not another skin.
 */
export function assessAskDeltaGate(
  ev: DeliveryEvidence,
  htmlContents: Map<string, string> = new Map(),
): DeliveryGateResult {
  const task = ev.taskText || "";
  if (!isDeltaRevisionAsk(task)) return { ok: true };
  if (!htmlContents.size) return { ok: true };
  for (const [p, html] of htmlContents) {
    if (htmlAddressesAskDelta(html, task)) return { ok: true };
    return {
      ok: false,
      message:
        `finish not accepted yet: ${p} does not implement the asked delta ` +
        `(fold/scroll-linked section open from the user ask). ` +
        "Research the technique, edit_file the current page to add scroll-driven fold/transition, " +
        "verify_ui, then finish — do not replace the whole site with another skin.",
    };
  }
  return { ok: true };
}

/**
 * Motion/delta revisions need a real research/idea step (copy-variated style).
 */
export function assessRevisionResearchGate(ev: DeliveryEvidence): DeliveryGateResult {
  const task = ev.taskText || "";
  // An explicit user research prohibition outranks this optional craft heuristic.
  // In particular, never make a local CSS revision impossible to finish merely
  // because the task contains a motion-adjacent noun or mentions scrolling as
  // a responsive overflow behavior.
  if (
    /\b(?:do\s+not|don't|without|no)\s+(?:use\s+)?(?:external\s+)?research\b/i.test(
      task,
    )
  ) {
    return { ok: true };
  }
  if (
    !isDeltaRevisionAsk(task) &&
    !(ev.revisionAsk && /\b(scroll|fold|motion|parallax)\b/i.test(task))
  ) {
    return { ok: true };
  }
  if (ev.externalResearchDone) return { ok: true };
  return {
    ok: false,
    message:
      "finish not accepted yet: this improve/fold/scroll ask requires a RESEARCH/IDEA step first " +
      "(research_brief or web_search on the scroll-fold / section-transition technique). " +
      "Then surgically edit the existing page — baseline peeks do not count as research.",
  };
}

/**
 * Stop endless full redesign loops after denials.
 * Applies to delta/revision asks AND open-UI/fresh showcase (rename-thrash).
 */
export function assessRedesignThrashGate(ev: DeliveryEvidence): DeliveryGateResult {
  const open = !!(ev.openUiAsk || ev.freshBuildAsk);
  const revision = isDeltaRevisionAsk(ev.taskText || "") || !!ev.revisionAsk;
  if (!open && !revision) return { ok: true };
  const rewrites = ev.postDenyFullRewrites || 0;
  const denies = ev.finishDenyCount || 0;
  // Open UI: allow one compositional scrap after deny; thrash = second+ scrap.
  const denyFloor = open || revision ? 1 : 2;
  const rewriteFloor = open || revision ? 2 : 3;
  if (denies >= denyFloor && rewrites >= rewriteFloor) {
    const ask = String(ev.taskText || "").replace(/\s+/g, " ").trim().slice(0, 220);
    return {
      ok: false,
      message:
        `finish not accepted yet: ${rewrites} full UI redesigns after ${denies} denial(s) — that is thrash. ` +
        "Stop inventing a new theme/title and dumping another whole page. " +
        (ask ? `USER ASK (lock this): ${ask}. ` : "") +
        "read_file the CURRENT index.html, edit_file ONLY the named craft tells from the last denial " +
        "(composition failures — not a rename), verify_ui, then finish.",
    };
  }
  return { ok: true };
}

/**
 * True when an edit_file is effectively a whole-page scrap/replace
 * (models dodge write_file thrash counters this way).
 */
export function isFullPageUiEdit(opts: {
  before?: string;
  oldText: string;
  newText: string;
}): boolean {
  const before = String(opts.before || "");
  const oldText = String(opts.oldText || "");
  const newText = String(opts.newText || "");
  if (!oldText || !newText) return false;
  // Large new document + oldText covering most of prior file.
  if (before.length >= 800) {
    if (oldText.length / before.length >= 0.55) return true;
    if (uiSimilarity(oldText, before) >= 0.82) return true;
  }
  // No before snapshot: still catch huge HTML dumps as full replaces.
  if (newText.length >= 4000 && oldText.length >= 2000) return true;
  if (
    /<!doctype html/i.test(newText) &&
    /<!doctype html/i.test(oldText) &&
    newText.length >= 2500 &&
    oldText.length >= 1500
  ) {
    return true;
  }
  return false;
}

/** Craft taste deny (stock/rename) — not process honesty. */
export function isCraftTasteDenyReason(reason: string): boolean {
  const r = String(reason || "");
  if (!r || isProceduralFinishDeny(r)) return false;
  return (
    /stock UI theater|token-clone|rename-thrash|rename thrash|saas-hero|stock-ai|hollow CDN|generic-dark|tells:/i.test(
      r,
    )
  );
}

/**
 * Soft polish / enhance asks must not scrap a working delivery into a new skin.
 * Major restyle transforms ("look like a notebook") may rewrite, but WHAT IS still
 * requires carrying forward identity/copy — that is prompt honesty, not this gate.
 */
export function revisionFullScrapBlocked(
  ev: DeliveryEvidence,
  beforeHtml: string,
): string | null {
  if (!ev.revisionAsk || ev.freshBuildAsk) return null;
  const ask = String(ev.taskText || "");
  // Allow whole-document rewrite for explicit restyle/transform asks.
  if (isExistingSiteTransformAsk(ask) && !isPolishRevisionAsk(ask)) return null;
  // Soft polish without transform language — block scrap.
  if (!isPolishRevisionAsk(ask) && !/\b(polish|refine|enhance|webgl|animation)\b/i.test(ask)) {
    // Generic revision (improve/fix) still blocks scrap when a real page exists.
    if (!/\b(improve|fix|redo|overhaul|redesign|rework)\b/i.test(ask)) return null;
  }
  // Tiny/empty files may need a full write.
  if (String(beforeHtml || "").trim().length < 800) return null;
  const askShort = ask.replace(/\s+/g, " ").trim().slice(0, 220);
  return (
    "full-page rewrite blocked on revision — keep the existing design system. " +
    (askShort ? `USER ASK: ${askShort}. ` : "") +
    "Prefer edit_file to add the asked polish / motion / WebGL on the current page. " +
    "Do not replace the document with a new stock theme or brand."
  );
}

/**
 * Refuse full-page scrap after denials (open UI + revision follow-ups).
 * Craft/stock denials: allow ONE compositional scrap to escape a bad first
 * delivery, then block further whole-page replaces (otherwise the model is
 * trapped: micro-edits fail progress, full rewrite blocked → token burn).
 * Process denials: allow up to one scrap before blocking.
 */
export function openUiFullRewriteBlocked(ev: DeliveryEvidence): string | null {
  const open = !!(ev.openUiAsk || ev.freshBuildAsk);
  const revision = !!ev.revisionAsk || isDeltaRevisionAsk(ev.taskText || "");
  if (!open && !revision) return null;
  if ((ev.finishDenyCount || 0) < 1) return null;
  const craftDeny = isCraftTasteDenyReason(ev.lastFinishDenyReason || "");
  const rewrites = ev.postDenyFullRewrites || 0;
  const ask = String(ev.taskText || "").replace(/\s+/g, " ").trim().slice(0, 220);
  if (craftDeny) {
    if (rewrites < 1) return null;
    return (
      "full-page rewrite blocked — already used the one compositional scrap after craft denial. " +
      (ask ? `USER ASK: ${ask}. ` : "") +
      "edit_file the current page for the named tells — do not start another whole-document theme."
    );
  }
  if (rewrites < 2) return null;
  return (
    "full-page rewrite blocked after repeated scraps. " +
    (ask ? `USER ASK: ${ask}. ` : "") +
    "edit_file a small existing snippet for the named criterion — do not replace the whole document."
  );
}

export interface DeliveryGateResult {
  ok: boolean;
  /** Corrective message for finish (ok stays true on the tool; finish not accepted). */
  message?: string;
  /**
   * Machine-readable reason for a denial, when the caller has to count or attribute it rather than read
   * the prose (e.g. `research-needs-open` is counted so the corrective passes stay bounded).
   */
  code?: string;
}

const START_HERE_RE = /(^|\/)start_here\.md$/i;
const UI_EXT_RE = /\.(html?|css|scss|jsx|tsx|vue|svelte)$/i;
const UI_SCRIPT_EXT_RE = /\.(?:mjs|cjs|js|ts)$/i;

/** UI surface paths that require deep baseline sampling under EXPECTATIONS. */
export function isUiDeliveryPath(relPath: string): boolean {
  const rel = String(relPath ?? "").replace(/\\/g, "/").trim();
  return !!rel && UI_EXT_RE.test(rel);
}

/** JS/TS can hold the real browser UI/data path, but is tracked only on UI-shaped runs. */
export function isUiScriptDeliveryPath(relPath: string): boolean {
  const rel = String(relPath ?? "").replace(/\\/g, "/").trim();
  return !!rel && UI_SCRIPT_EXT_RE.test(rel);
}

/** Record a successful baseline_read path. Marks post-write review when applicable. */
export function noteBaselineRead(ev: DeliveryEvidence, relPath: string): void {
  const rel = String(relPath ?? "").replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (!rel) return;
  if (!ev.baselineReads.includes(rel)) ev.baselineReads.push(rel);
  if (ev.uiWrites.length >= 1 && isDeepSamplePath(rel)) {
    ev.reviewedAfterWrite = true;
  }
  // Folder / file names alone poison product identity (e.g. …/brand-site/index.html).
  const idents = extractContentIdentityFromPath(rel);
  if (idents.size) {
    const set = new Set(ev.baselineContentIdentities ?? []);
    for (const id of idents) set.add(id);
    ev.baselineContentIdentities = [...set];
  }
}

/** Merge distinctive style fingerprints from a baseline sample body. */
export function noteBaselineSampleText(ev: DeliveryEvidence, text: string): void {
  const next = extractStyleFingerprints(text);
  if (next.size) {
    const set = new Set(ev.baselineFingerprints ?? []);
    for (const f of next) set.add(f);
    ev.baselineFingerprints = [...set];
  }
  const idents = extractContentIdentityFromText(text);
  if (idents.size) {
    const set = new Set(ev.baselineContentIdentities ?? []);
    for (const id of idents) set.add(id);
    ev.baselineContentIdentities = [...set];
  }
}

/** Stopwords / generic path segments — not product identity. */
const PATH_IDENTITY_STOP = new Set([
  "apps",
  "and",
  "websites",
  "website",
  "fully",
  "made",
  "projects",
  "project",
  "src",
  "public",
  "assets",
  "css",
  "js",
  "ts",
  "tsx",
  "html",
  "index",
  "app",
  "main",
  "components",
  "component",
  "pages",
  "page",
  "design",
  "examples",
  "example",
  "notes",
  "ui",
  "styles",
  "style",
  "theme",
  "themes",
  "compiled",
  "handoff",
  "reference",
  "frontend",
  "backend",
  "supabase",
  "migrations",
  "tools",
  "variated",
  "copy",
  "graphical",
  "formats",
  "images",
  "dont",
  "be",
  "style",
  "biast",
  "site",
  "sites",
  "pack",
  "packs",
  "digital",
  "premium",
  "assets",
  "design",
]);

/**
 * Product-ish identity tokens from a baseline relative path.
 * `apps/.../acme-shop/index.html` → acme, acme-shop (not generic folder noise).
 */
export function extractContentIdentityFromPath(relPath: string): Set<string> {
  const out = new Set<string>();
  const rel = String(relPath ?? "").replace(/\\/g, "/").toLowerCase();
  for (const seg of rel.split("/")) {
    const base = seg.replace(/\.[a-z0-9]+$/i, "");
    if (base.length < 4 || PATH_IDENTITY_STOP.has(base)) continue;
    if (/^(website|design|example|landing|brutalist|notes)/i.test(base) && base.length < 14) {
      continue;
    }
    // Multi-part product folders: brand-site → brand + brand-site
    if (base.includes("-") || base.includes("_")) {
      out.add(base.replace(/[_]+/g, "-"));
      for (const part of base.split(/[-_]/)) {
        if (part.length >= 4 && !PATH_IDENTITY_STOP.has(part)) out.add(part);
      }
    } else if (/^[a-z][a-z0-9]{3,}$/.test(base)) {
      out.add(base);
    }
  }
  return out;
}

/**
 * Titles / brand chrome from sample bodies (not style tokens).
 */
export function extractContentIdentityFromText(text: string): Set<string> {
  const out = new Set<string>();
  const raw = String(text || "");
  for (const m of raw.matchAll(/<title>([^<]{2,80})<\/title>/gi)) {
    const title = m[1].replace(/\s+/g, " ").trim();
    const head = title.split(/[-–—|:/]/)[0]?.trim() || "";
    const brand = head.replace(/[^a-zA-Z0-9]+/g, "").toLowerCase();
    if (brand.length >= 4 && brand.length <= 32) out.add(brand);
    for (const w of head.toLowerCase().split(/[^a-z0-9]+/)) {
      if (w.length >= 4 && !PATH_IDENTITY_STOP.has(w)) out.add(w);
    }
  }
  // BRAND // Product chrome in samples
  for (const m of raw.matchAll(/\b([A-Z][A-Z0-9]{2,})\s*\/\/\s*[A-Za-z]/g)) {
    out.add(m[1].toLowerCase());
  }
  return out;
}

/**
 * Delivery reuses corpus product naming/content from samples opened this run.
 */
export function baselineContentCloneScore(
  html: string,
  identities: Iterable<string> | undefined,
): { score: number; tells: string[]; hits: string[] } {
  const ids = [...(identities ?? [])]
    .map((s) => String(s).toLowerCase().trim())
    .filter((s) => s.length >= 4);
  if (!ids.length) return { score: 0, tells: [], hits: [] };
  const h = String(html || "").toLowerCase();
  const title = ((html.match(/<title>([^<]*)/i) || [])[1] || "").toLowerCase();
  const hits: string[] = [];
  for (const id of ids) {
    const re = new RegExp(
      `\\b${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/-/g, "[-_]?")}\\b`,
      "i",
    );
    if (re.test(h) || title.includes(id.replace(/-/g, ""))) hits.push(id);
  }
  const uniq = [...new Set(hits)];
  if (!uniq.length) return { score: 0, tells: [], hits: [] };
  let score = 0;
  const tells: string[] = [];
  // Title / brand reuse is the hard fail — full product clone.
  if (uniq.some((id) => title.includes(id.replace(/-/g, "")) || reTitleHas(title, id))) {
    score += 5;
    tells.push(`cloned baseline product identity in title (${uniq.slice(0, 3).join(", ")})`);
  }
  if (uniq.length >= 1) {
    score += 3;
    tells.push(`reused baseline product name/copy (${uniq.slice(0, 4).join(", ")})`);
  }
  if (uniq.length >= 2) score += 2;
  return { score, tells, hits: uniq };
}

function reTitleHas(title: string, id: string): boolean {
  return new RegExp(
    `\\b${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/-/g, "[-_]?")}\\b`,
    "i",
  ).test(title);
}

/**
 * Distinctive fonts / hex / craft classes — for import-clone detection.
 * Ignores ubiquitous neutrals (black/white/gray, system fonts).
 */
export function extractStyleFingerprints(text: string): Set<string> {
  const out = new Set<string>();
  const raw = String(text || "");
  for (const m of raw.matchAll(/family=([^&"'>\s]+)/gi)) {
    for (const part of decodeURIComponent(m[1]).split("|")) {
      const name = part.split(":")[0].replace(/\+/g, " ").trim();
      if (name.length >= 3 && !/^(sans-serif|serif|monospace|system-ui|ui-sans|ui-mono)$/i.test(name)) {
        out.add(`font:${name.toLowerCase()}`);
      }
    }
  }
  for (const m of raw.matchAll(/font-family\s*:\s*([^;}\n]+)/gi)) {
    for (const part of m[1].split(",")) {
      const name = part.replace(/['"]/g, "").trim();
      if (
        name.length >= 3 &&
        !/^(sans-serif|serif|monospace|system-ui|ui-sans|ui-mono|cursive|fantasy|inherit|initial)$/i.test(
          name,
        )
      ) {
        out.add(`font:${name.toLowerCase()}`);
      }
    }
  }
  const NEUTRAL =
    /^(000000|ffffff|111111|222222|333333|444444|555555|666666|777777|888888|999999|aaaaaa|bbbbbb|cccccc|dddddd|eeeeee|0a0a0a|0f0f0f|1a1a1a|fafafa|f5f5f5|f8f8f8|fefefe)$/i;
  for (const m of raw.matchAll(/#([0-9a-fA-F]{6})\b/g)) {
    const hex = m[1].toLowerCase();
    if (!NEUTRAL.test(hex)) out.add(`hex:#${hex}`);
  }
  for (const m of raw.matchAll(
    /\.((?:cyber|neon|holo|glass|matrix|neural|aether|nexus)[-a-z0-9_]*)\b/gi,
  )) {
    out.add(`cls:${m[1].toLowerCase()}`);
  }
  return out;
}

/**
 * Lazy teenager mode: delivery reuses distinctive tokens from baseline samples
 * opened this run (fonts + palette + craft classes from cystyle/Variated/etc.).
 */
export function baselineImportCloneScore(
  html: string,
  sampleFingerprints: Iterable<string> | undefined,
): { score: number; tells: string[]; overlaps: string[] } {
  const sample = new Set(
    [...(sampleFingerprints ?? [])].map((s) => String(s).toLowerCase()).filter(Boolean),
  );
  if (!sample.size) return { score: 0, tells: [], overlaps: [] };
  const delivery = extractStyleFingerprints(html);
  const overlaps = [...delivery].filter((f) => sample.has(f));
  const fonts = overlaps.filter((f) => f.startsWith("font:"));
  const hexes = overlaps.filter((f) => f.startsWith("hex:"));
  const classes = overlaps.filter((f) => f.startsWith("cls:"));
  const tells: string[] = [];
  let score = 0;
  if (fonts.length >= 2) {
    score += 3;
    tells.push(`imported sample fonts (${fonts.slice(0, 3).join(", ")})`);
  } else if (fonts.length === 1) {
    score += 1;
    tells.push(`imported sample font (${fonts[0]})`);
  }
  if (hexes.length >= 2) {
    score += 3;
    tells.push(`imported sample palette (${hexes.slice(0, 3).join(", ")})`);
  } else if (hexes.length === 1) {
    score += 1;
    tells.push(`imported sample hex (${hexes[0]})`);
  }
  if (classes.length >= 1) {
    score += 2;
    tells.push(`imported sample craft classes (${classes.slice(0, 3).join(", ")})`);
  }
  // Two different fingerprint kinds overlapping is enough to smell like a lift.
  const kinds = [fonts.length > 0, hexes.length > 0, classes.length > 0].filter(Boolean).length;
  if (kinds >= 2 && score < 5) score = Math.max(score, 5);
  return { score, tells, overlaps };
}

/**
 * Heuristic stock/clone rejects — used when brainJudgment is off or craft judge
 * fails to parse. When brain owns taste, finish skips these and uses judgeCraft.
 */
export function assessHardCraftRejects(
  htmlContents: Map<string, string>,
  ev?: DeliveryEvidence,
): DeliveryGateResult {
  if (!htmlContents.size) return { ok: true };
  let worstGeneric: { score: number; tells: string[]; path: string } | null = null;
  let worstClone: { score: number; tells: string[]; path: string } | null = null;
  let worstImport: { score: number; tells: string[]; path: string } | null = null;
  let worstContent: { score: number; tells: string[]; path: string } | null = null;
  for (const [p, html] of htmlContents) {
    const g = genericShowcaseScore(html);
    if (!worstGeneric || g.score > worstGeneric.score) worstGeneric = { ...g, path: p };
    const c = baselineTokenCloneScore(html);
    if (!worstClone || c.score > worstClone.score) worstClone = { ...c, path: p };
    const i = baselineImportCloneScore(html, ev?.baselineFingerprints);
    if (!worstImport || i.score > worstImport.score) worstImport = { ...i, path: p };
    const content = baselineContentCloneScore(html, ev?.baselineContentIdentities);
    if (!worstContent || content.score > worstContent.score) {
      worstContent = { ...content, path: p };
    }
  }
  if (worstContent && worstContent.score >= 5) {
    return {
      ok: false,
      message:
        `finish not accepted yet: ${worstContent.path} clones product identity/content from ` +
        `baseline samples opened this run (tells: ${worstContent.tells.join("; ")}). ` +
        "Baseline is a QUALITY meter — never reuse corpus brand names, titles, or product copy. " +
        "Invent an original subject for the USER ask, verify_ui, then finish.",
    };
  }
  if (worstGeneric && worstGeneric.score >= 5) {
    // Delta revise (add fold/scroll): don't force another full redesign for CDN tells —
    // ask-delta + thrash gates handle the real failure mode.
    if (!isDeltaRevisionAsk(ev?.taskText || "")) {
      return {
        ok: false,
        message:
          `finish not accepted yet: ${worstGeneric.path} still reads as stock UI theater ` +
          `(tells: ${worstGeneric.tells.join("; ")}). ` +
          "Fix ONLY those tells for the USER ask — prefer edit_file / targeted rewrite of the failing bits. " +
          "Do not swap to another fake product name or dump a new template. " +
          "Subject/name/copy should come from the ask, not a recycled lab brand. verify_ui after the fix.",
      };
    }
  }
  if (worstClone && worstClone.score >= 5) {
    return {
      ok: false,
      message:
        `finish not accepted yet: ${worstClone.path} looks like a token-clone of sampled baseline CSS ` +
        `(tells: ${worstClone.tells.join("; ")}). Invent an original visual system for THIS ask — ` +
        "different type, palette, composition — then verify_ui again.",
    };
  }
  if (worstImport && worstImport.score >= 5) {
    return {
      ok: false,
      message:
        `finish not accepted yet: ${worstImport.path} imports distinctive look tokens from ` +
        `baseline samples opened this run (tells: ${worstImport.tells.join("; ")}). ` +
        "That is lazy copy-from-benchmark behavior. Study samples for QUALITY/COMPLEXITY only — " +
        "do not reuse their fonts, hex palette, or craft class names. Invent an original system, " +
        "verify_ui, then finish.",
    };
  }
  return { ok: true };
}

/**
 * Record a UI-ish project write path.
 * Does NOT unlock finish — baseline review must happen after the write.
 */
export function noteUiWrite(
  ev: DeliveryEvidence,
  relPath: string,
  opts: { includeScripts?: boolean } = {},
): void {
  const rel = String(relPath ?? "").replace(/\\/g, "/").trim();
  if (!rel || (!UI_EXT_RE.test(rel) && !(opts.includeScripts && UI_SCRIPT_EXT_RE.test(rel)))) {
    return;
  }
  if (!ev.uiWrites.includes(rel)) ev.uiWrites.push(rel);
  // Any new UI write invalidates prior verify_ui proof.
  ev.verifyUiAfterLastWrite = false;
  ev.verifyUiSinceLastWrite = 0;
  ev.verifyCoverageGap = false;
  ev.verifyCoverageNotes = [];
  ev.verifyUiShotPaths = [];
  ev.verifyUiUncaughtErrors = 0;
  ev.verifyUiConsoleErrors = 0;
  ev.verifyUiFailedLoads = 0;
  ev.verifyUiRuntimeMessages = [];
  ev.writeSinceLastStepMark = true;
  // Stale verify from before this write cannot unlock the next [x].
  ev.verifySinceLastStepMark = false;
}

/**
 * Mechanical pause before destroying a living UI. It does not grade the
 * inventory's prose; it merely makes the model externalize one before the
 * irreversible-looking rewrite. The finish brain judges semantic parity.
 */
export function assessRevisionChangeInventoryGate(
  ev: DeliveryEvidence,
  path: string,
  before: string,
  wholesale: boolean,
): DeliveryGateResult {
  if (
    !wholesale ||
    !ev.revisionAsk ||
    ev.freshBuildAsk ||
    !String(before || "").trim() ||
    ev.changeInventoryDone
  ) {
    return { ok: true };
  }
  ev.changeInventoryRequested = true;
  return {
    ok: false,
    message:
      `rewrite paused for parity: ${path} already exists. Read the current delivery, then use ` +
      "todo (or plan_write in PLAN MODE) to list the features/behaviors and living identity you will preserve, " +
      "what this ask changes, and anything you may intentionally drop. Then retry the rewrite. " +
      "This is disclosure/inventory evidence; the craft judge will compare before vs after at finish.",
  };
}

/** Record a structurally complete model-authored inventory (proactive or after pause). */
export function noteRevisionChangeInventory(ev: DeliveryEvidence, text: string): void {
  if (!ev.revisionAsk) return;
  const inventory = String(text || "").trim();
  if (inventory.length < 20) return;
  const namesPreserve = /\b(keep|kept|preserv\w*|retain\w*|unchanged)\b/i.test(inventory);
  const namesChange = /\b(change\w*|rework\w*|replace\w*|add\w*|update\w*|redesign\w*)\b/i.test(
    inventory,
  );
  const namesDrop = /\b(drop\w*|remov\w*|omit\w*|retir\w*|nothing dropped|none dropped|no features? dropped)\b/i.test(
    inventory,
  );
  // Deterministic code validates only the three disclosure slots. Whether the
  // named features are accurate/relevant belongs to the finish brain.
  if (!namesPreserve || !namesChange || !namesDrop) return;
  ev.changeInventoryDone = true;
  ev.changeInventoryText = inventory.slice(0, 6000);
}

/** Mark a successful full replacement of a file that had pre-run content. */
export function noteWholesaleUiReplacement(ev: DeliveryEvidence, relPath: string): void {
  const rel = String(relPath || "").replace(/\\/g, "/").trim();
  if (!rel) return;
  ev.wholesaleUiReplacement = true;
  const paths = new Set(ev.replacedUiPaths ?? []);
  paths.add(rel);
  ev.replacedUiPaths = [...paths];
}

export function revisionParityRequired(ev: DeliveryEvidence): boolean {
  return !!(
    ev.revisionAsk &&
    !ev.freshBuildAsk &&
    ev.wholesaleUiReplacement &&
    (ev.replacedUiPaths?.length || ev.uiBefore?.size)
  );
}

/** Fallback-only disclosure check when the model craft judge is unavailable. */
export function summaryAccountsForRevisionParity(summary: string): boolean {
  const text = String(summary || "");
  const kept = /\b(kept|preserv\w*|retained|carried forward|unchanged)\b/i.test(text);
  const changed = /\b(changed|reworked|replaced|added|updated|redesigned|rewrote)\b/i.test(text);
  const dropped = /\b(dropped|removed|omitted|retired|none (?:was |were )?dropped|no features? (?:was |were )?dropped)\b/i.test(
    text,
  );
  return kept && changed && dropped;
}

export function assessRevisionParityDisclosureGate(
  ev: DeliveryEvidence,
  summary: string | undefined,
): DeliveryGateResult {
  if (!revisionParityRequired(ev)) return { ok: true };
  if (summaryAccountsForRevisionParity(String(summary || ""))) return { ok: true };
  return {
    ok: false,
    message:
      "finish not accepted yet: this revision replaced an existing UI wholesale. In the user-facing summary, " +
      "account for parity explicitly: what was KEPT, what CHANGED, and what was intentionally DROPPED " +
      "(say 'none dropped' when applicable, and explain any conscious drop). Do not edit the page merely to satisfy this disclosure.",
  };
}

/** Count full write_file replacements after finish denials (redesign thrash). */
export function noteFullUiRewriteAfterDeny(ev: DeliveryEvidence): void {
  if (!ev.finishDenyCount) return;
  ev.postDenyFullRewrites = (ev.postDenyFullRewrites || 0) + 1;
}

export function sampleReads(ev: DeliveryEvidence): string[] {
  return ev.baselineReads.filter((p) => !START_HERE_RE.test(p));
}

/**
 * Shell index.html / entry stubs and READMEs are not craft evidence — need
 * CSS/TS/JS (or named craft modules) that reveal complexity.
 */
export function isDeepSamplePath(relPath: string): boolean {
  const n = String(relPath ?? "").replace(/\\/g, "/").toLowerCase();
  if (!n || START_HERE_RE.test(n)) return false;
  // README / docs are orientation, not craft density evidence.
  if (/\.(md|txt)$/i.test(n)) return false;
  // Finished product / feature modules under fully-made — not a craft bar.
  if (/(^|\/)fully made projects\//i.test(n)) {
    const craftish =
      /\.(css|scss)$/i.test(n) ||
      /(design-system|theme[-_.\/]|\/themes?\/|tokens?|variables|layout[-_]|motion|typography|shader|brutal|ai-design)/i.test(
        n,
      );
    if (!craftish) return false;
  }
  // Vite/React entry shells — not craft density (same class as index.html).
  if (/(^|\/)(app|main|index)\.(css|scss|tsx?|jsx?)$/i.test(n)) return false;
  if (/\.(css|scss|tsx?|jsx?|vue|svelte)$/i.test(n)) return true;
  if (/(design-system|theme-|brutal|layout-engine|ai-design|component-)/i.test(n)) return true;
  // Bare app shell entry is shallow.
  if (/(^|\/)index\.html?$/i.test(n)) return false;
  return false;
}

export function deepSampleReads(ev: DeliveryEvidence): string[] {
  return sampleReads(ev).filter(isDeepSamplePath);
}

/**
 * Stock UI theater cluster — co-occurring tells of unconditioned AI demo pages.
 * Individual techniques alone do not fail; the cluster does.
 *
 * FREEZE (brain-first / no-rigid-word-matching): do NOT add brand names, Title //
 * patterns, glass/bento/telemetry word hits, or new cluster scorers. Fallback only
 * when brainJudgment is off or craft judge parse fails. Taste ownership = judgeCraft.
 */
export function genericShowcaseScore(html: string): { score: number; tells: string[] } {
  const h = html.toLowerCase();
  const tells: string[] = [];
  let score = 0;
  const hit = (n: number, label: string, re: RegExp): void => {
    if (re.test(h) || re.test(html)) {
      score += n;
      tells.push(label);
    }
  };
  hit(2, "Tailwind CDN", /cdn\.tailwindcss\.com/);
  hit(1, "Inter as default UI font", /fonts\.googleapis\.com\/css2\?[^"'>\s]*inter|fontFamily:\s*\{[^}]*sans:\s*\[[^\]]*Inter/i);
  hit(
    2,
    "glass + neon cyber palette",
    /(glass-panel|glassmorphism|holo-card|backdrop-filter:\s*blur)[\s\S]{0,1200}(purple|#c084fc|#818cf8|indigo|#00ff66|#00f6ff|#00ffaa|matrix|#ff007f|#ff0055|cyber-pink|from-sky|to-purple|ion\.|violet)/i,
  );
  hit(
    2,
    "stock interactive-lab framing",
    /(awwwards|pure artistry|nexus|synapse|aetheria|frontend mastery|craft pillars|autonomous frontend|quantum-?spatial|neural runtime|chrono-spatial).{0,280}(particle|physics|web audio|constellation|shader|telemetry|synth|matrix console|kernel)/i,
  );
  hit(1, "stock dark cyber chrome", /#030712|#050508|#020408|cyber-minimal|a-grade craft|matrix green|scanline|void:\s*['\"]?#020408/i);
  hit(1, "Lucide/GSAP demo chrome", /unpkg\.com\/lucide|cdnjs\.cloudflare\.com\/ajax\/libs\/gsap|data-lucide/);
  hit(1, "Chart.js dashboard filler", /cdn\.jsdelivr\.net\/npm\/chart\.js|new\s+Chart\s*\(/i);
  hit(1, "fake brand lab naming", /\b(nexus\.engine|synapse\s*\/\/|aetheria\s*\/\/|v\d+\.\d+\.\d+-pro)\b/i);
  // Classic CDN collage: Tailwind + Lucide + Inter together is the default LLM mockup.
  if (
    /cdn\.tailwindcss\.com/i.test(html) &&
    /unpkg\.com\/lucide|data-lucide/i.test(html) &&
    /family=Inter|Inter:/i.test(html)
  ) {
    score += 2;
    tells.push("Tailwind+Inter+Lucide CDN collage");
  }

  // Post-ban escape: drop Tailwind, keep fake "BRAND // KERNEL" instrument OS.
  const theater = fakeInstrumentTheaterScore(html);
  score += theater.score;
  for (const t of theater.tells) tells.push(t);

  return { score, tells };
}

/**
 * Structural "fake product / telemetry OS" theater — brand-agnostic heuristics.
 * FREEZE: do not grow jargon lists or BRAND // fixtures. Spare tire for brain off only.
 */
export function fakeInstrumentTheaterScore(html: string): { score: number; tells: string[] } {
  const tells: string[] = [];
  let score = 0;
  const hit = (n: number, label: string, ok: boolean): void => {
    if (ok) {
      score += n;
      tells.push(label);
    }
  };

  hit(2, "BRAND // product chrome", /\b[A-Z][A-Z0-9]{2,}\s*\/\/\s*[A-Za-z]/.test(html));
  hit(1, "fake version badge", /\bv\d+\.\d+(\.\d+)?(-[A-Z0-9]+)?\b/.test(html));
  const jargon = [
    "telemetry",
    "tensor",
    "swarm",
    "kernel",
    "shard",
    "quantized",
    "topology",
    "coherence",
    "neural",
    "matrix",
    "runtime",
    "ops",
  ];
  const jargonHits = jargon.filter((w) => new RegExp(`\\b${w}\\b`, "i").test(html)).length;
  hit(2, "jargon density (fake ops product)", jargonHits >= 4);
  hit(1, "jargon density (elevated)", jargonHits >= 7);
  const canvasCount = (html.match(/<canvas\b/gi) || []).length;
  hit(
    2,
    "random sparkline/canvas theater",
    canvasCount >= 3 && /Math\.random\s*\(/.test(html),
  );
  hit(
    1,
    "live pulse + fabricated % metrics",
    /pulse-dot|pulse-ring/i.test(html) &&
      /\d+(\.\d+)?%\b/.test(html) &&
      /\b(latency|coherence|vram|shards?)\b/i.test(html),
  );
  hit(
    1,
    "theme switcher filler (dark/oled/paper)",
    /setTheme\s*\(|data-theme\s*=\s*["'](obsidian|paper|oled)/i.test(html) &&
      /DARK|OLED|PAPER/i.test(html),
  );
  return { score, tells };
}

/**
 * Detect "I read design-system.css and pasted its tokens into a showcase lab"
 * — common failure mode after sampling Variated/Frontend designer CSS.
 */
export function baselineTokenCloneScore(html: string): { score: number; tells: string[] } {
  const tells: string[] = [];
  let score = 0;
  const hit = (n: number, label: string, ok: boolean): void => {
    if (ok) {
      score += n;
      tells.push(label);
    }
  };
  const hasInter = /family=Inter|font-family:\s*['"]?Inter|'Inter'|\"Inter\"/i.test(html);
  const hasSpace = /Space\+Grotesk|Space Grotesk/i.test(html);
  const hasMono = /JetBrains\+Mono|JetBrains Mono/i.test(html);
  hit(2, "cloned Inter+Space Grotesk+JetBrains stack", hasInter && hasSpace && hasMono);
  hit(2, "cloned #09090b + #f97316 token pair", /#09090b/i.test(html) && /#f97316/i.test(html));
  hit(
    2,
    "glass/card + particle/canvas sandbox filler",
    /(glass-card|backdrop-filter:\s*blur|backdrop-blur)[\s\S]{0,4000}(particle|heroCanvas|injectParticles|canvas.*sandbox|procedural)/i.test(
      html,
    ),
  );
  hit(
    1,
    "generic studio/workbench showcase framing",
    /(architectural (studio|engineering)|elite frontend|live state workbench|frontend engineering & design studio|clasp\.studio)/i.test(
      html,
    ),
  );
  hit(1, "Tailwind CDN with token theme extend", /cdn\.tailwindcss\.com[\s\S]{0,800}f97316|cdn\.tailwindcss\.com[\s\S]{0,800}09090b/i.test(html));
  return { score, tells };
}

export function assessmentCitesSamples(assessment: string, samples: string[]): boolean {
  const a = assessment.toLowerCase();
  for (const s of samples) {
    const base = s.split("/").pop() || s;
    const folder = s.split("/")[0] || "";
    if (base.length >= 4 && a.includes(base.toLowerCase())) return true;
    if (folder.length >= 4 && a.includes(folder.toLowerCase())) return true;
    if (a.includes(s.toLowerCase())) return true;
  }
  return false;
}

/** Assessment must speak to bar/complexity — not only "used Space Grotesk like the CSS". */
export function assessmentAddressesBar(assessment: string): boolean {
  return /(complex|densit|interact|motion|anti-?pattern|craft|depth|quality bar|not clone|original|avoided|instead of)/i.test(
    assessment,
  );
}

/**
 * Domain/meaning heuristics are observations for the contract auditor, not finish
 * authority. They remain available to the fresh auditor as named sensors while
 * objective scope/tool/provenance gates stay deterministic.
 */
export function collectSemanticDeliverySensors(
  ev: DeliveryEvidence,
  htmlContents: Map<string, string> = new Map(),
): Array<{ sensor: string; ok: boolean; detail: string }> {
  if (!ev.uiWrites.length) return [];
  const currentPaths = ev.uiWrites.filter((file) => htmlContents.has(file));
  const sensors: Array<{ sensor: string; ok: boolean; detail: string }> = [
    {
      sensor: "artifact_source_state",
      ok: currentPaths.length > 0,
      detail: currentPaths.length
        ? `current source captured for ${currentPaths.join(", ")}`
        : `no current source body captured for changed artifacts: ${ev.uiWrites.join(", ")}`,
    },
    {
      sensor: "artifact_current_render",
      ok: ev.verifyUiAfterLastWrite === true && !!ev.verifyUiShotPaths?.length,
      detail:
        ev.verifyUiAfterLastWrite === true && ev.verifyUiShotPaths?.length
          ? `current post-write render evidence: ${ev.verifyUiShotPaths.join(", ")}`
          : "current post-write render evidence is absent; visible criteria remain unknown until inspected",
    },
  ];
  if (ev.visualComparisonRequired) {
    sensors.push({
      sensor: "artifact_before_render",
      ok: !!ev.uiBeforeShotPaths?.length,
      detail: ev.uiBeforeShotPaths?.length
        ? `relevant pre-edit render evidence: ${ev.uiBeforeShotPaths.join(", ")}`
        : `pre-edit render unavailable${ev.uiBeforeCaptureError ? `: ${ev.uiBeforeCaptureError}` : ""}`,
    });
  }
  const askDelta = assessAskDeltaGate(ev, htmlContents);
  sensors.push({
    sensor: "ask_delta",
    ok: askDelta.ok,
    detail: askDelta.ok
      ? "asked interaction is present in captured source"
      : (askDelta.message || "asked interaction is absent from captured source"),
  });
  return sensors;
}

/**
 * Structural finish gates only (process honesty — not taste).
 * Taste (stock showcase / token-clone) lives in craft-judge when brain owns,
 * or assessHardCraftRejects when brain is off / parse fail.
 */
export function assessDeliveryStructural(
  ev: DeliveryEvidence,
  htmlContents: Map<string, string> = new Map(),
  opts?: { deferTasteToBrain?: boolean; deferSemanticsToTaskAuditor?: boolean },
): DeliveryGateResult {
  if (!ev.uiWrites.length) return { ok: true };

  if (!opts?.deferSemanticsToTaskAuditor) {
    const postDeny = assessPostDenyProgressGate(ev, htmlContents);
    if (!postDeny.ok) return postDeny;

    const postHelp = assessPostDenyHelpGate(ev, htmlContents);
    if (!postHelp.ok) return postHelp;

    const stepTodo = assessStepScopedTodoGate(ev);
    if (!stepTodo.ok) return stepTodo;

    const thrash = assessRedesignThrashGate(ev);
    if (!thrash.ok) return thrash;

    const revResearch = assessRevisionResearchGate(ev);
    if (!revResearch.ok) return revResearch;

    const askDelta = assessAskDeltaGate(ev, htmlContents);
    if (!askDelta.ok) return askDelta;
  }

  // Critique / improve asks: prior RESULT theater must not pass as a real change.
  // Fresh-build asks: overwriting with near-identical existing content also fails.
  // Delta fold/scroll asks: surgical edit may stay similar IF the asked interaction landed.
  // Multi-path: if ANY write carries the ask (e.g. rabbits.html), secondary nav-only
  // index.html near-identical must not block finish.
  if (!opts?.deferSemanticsToTaskAuditor && (ev.revisionAsk || ev.freshBuildAsk) && ev.uiBefore?.size) {
    const task = ev.taskText || "";
    if (askEvidenceOnDisk(task, htmlContents, ev.uiWrites || [])) {
      // ask delivered — skip lazy near-identical on secondary paths
    } else {
    const delta = isDeltaRevisionAsk(task);
    const lazy: string[] = [];
    for (const p of ev.uiWrites) {
      const before = ev.uiBefore.get(p);
      const after = htmlContents.get(p);
      if (before == null || after == null) continue;
      if (delta && htmlAddressesAskDelta(after, task)) continue;
      if (htmlGainedAskContent(before, after, task)) continue;
      if (isNearIdenticalUi(before, after)) lazy.push(p);
    }
    if (lazy.length) {
      const paths = lazy.join(", ");
      if (delta) {
        return {
          ok: false,
          message:
            `finish not accepted yet: revision delta ask — ${paths} still missing ` +
            "the fold/scroll interaction. Prefer edit_file on the current page after research_brief; " +
            "do not claim done without the asked motion.",
        };
      }
      if (ev.freshBuildAsk) {
        return {
          ok: false,
          message:
            `finish not accepted yet: fresh-build ask — ${paths} is still near-identical ` +
            "to the pre-run file. Deliver a real new surface for the ask — " +
            "do not preview or lightly restyle the old delivery and claim it done.",
        };
      }
      return {
        ok: false,
        message:
          `finish not accepted yet: revision ask — ${paths} is still near-identical ` +
          "to the pre-run file. Keep the EXISTING design system (palette, type, composition, brand). " +
          "Make a visible delta for THIS ask with edit_file (polish / motion / WebGL layer). " +
          "Do not scrap the page into a new stock theme or invent a new product name.",
      };
    }
    }
  }

  // A missing bar is visible in the compile receipt/status, not a runtime cage.
  // Honest evidence and the craft judge still apply; absence of SETUP state alone
  // must never make an otherwise valid delivery impossible to finish.

  const samples = sampleReads(ev);
  const deep = deepSampleReads(ev);

  // Attachments: COMPOSE must feature subject pixels; CLONE must recreate (not photo-drop).
  if (ev.cloneFromReference) {
    let cheat = false;
    let recreated = false;
    for (const [, html] of htmlContents) {
      if (htmlIsCloneScreenshotHeroCheat(html)) cheat = true;
      if (htmlHasCloneRecreationSignal(html)) recreated = true;
    }
    if (cheat) {
      return { ok: false, message: CLONE_SCREENSHOT_HERO_REJECT_MESSAGE };
    }
    if (!recreated) {
      return { ok: false, message: CLONE_RECREATE_REQUIRED_MESSAGE };
    }
  } else if (ev.attachmentComposeAsk) {
    let strong = false;
    let weakOnly = false;
    for (const [, html] of htmlContents) {
      if (htmlHasStrongLocalImageRef(html)) strong = true;
      else if (htmlHasWeakLocalImageRef(html)) weakOnly = true;
    }
    if (!strong) {
      return {
        ok: false,
        message: weakOnly
          ? WEAK_SUBJECT_REJECT_MESSAGE
          : "finish not accepted yet: an image was attached for a compose ask, but the UI " +
            "never loads a local subject image as dominant media (e.g. clasp-attach-0.jpg as " +
            "<img> / full-bleed background). Do not replace the subject with particles + caption. " +
            "Wire the staged subject file into the first viewport, verify_ui, then finish.",
      };
    }
  }

  // Taste hard rejects: skip when brain path owns craft (judgeCraft / fallback).
  if (!opts?.deferTasteToBrain) {
    const hard = assessHardCraftRejects(htmlContents, ev);
    if (!hard.ok) return hard;
  }

  if (opts?.deferSemanticsToTaskAuditor) return { ok: true };

  // ## STANDARD is the portable craft bar. When it is served, do NOT force a
  // baseline folder raid (that becomes cystyle/inspiration laziness). Baseline
  // samples are optional post-write spot-checks only when STANDARD is absent.
  if (!ev.expectationsServed && !ev.standardServed) return { ok: true };

  // Thin context + ask evidence: do not invent EXPECTATIONS theater doom loops.
  if (thinContextAllowsFinish(ev, htmlContents)) return { ok: true };

  if (ev.standardServed) {
    // STANDARD-only craft review path — still require post-write honesty for UI writes.
    if (ev.uiWrites.length >= 1 && ev.expectationsServed && ev.baselineReads.length > 0) {
      // If they peeked the corpus, demand it was AFTER write + at least one deep sample.
      if (!ev.reviewedAfterWrite) {
        return {
          ok: false,
          message:
            "finish not accepted yet: you opened the baseline, but only as a pre-write mood board " +
            "or shallow peek. ## STANDARD is already the craft bar — either measure against STANDARD " +
            "without raiding the corpus, OR baseline_read a deep craft file AFTER your write and " +
            "revise if short. Do not open finished corpus product sites for inspiration.",
        };
      }
    }
    return { ok: true };
  }

  // No STANDARD: do not force a corpus raid (that leaves the user's project).
  // If they did open the baseline, keep post-write / deep-sample honesty.
  if (ev.expectationsServed && samples.length === 0) {
    return { ok: true };
  }

  // 1b) Shell index.html / README stubs are not craft evidence — need deep samples.
  if (ev.expectationsServed && deep.length < 1) {
    return {
      ok: false,
      message:
        "finish not accepted yet: baseline review reads are too shallow " +
        "(shell index.html / App.css / README / entry stubs). " +
        "AFTER your delivery exists, baseline_read at least one deep craft file " +
        "(design-system.css, theme-*.css, real layout modules) and compare density/" +
        "interaction/motion — then REVISE if short of the bar. Do not paste sample tokens. " +
        `Reads: [${samples.join(", ") || "none"}].`,
    };
  }

  // 1c) Review must come AFTER the write — not peek-then-clone, not write-with-no-review.
  if (ev.expectationsServed && ev.uiWrites.length >= 1 && !ev.reviewedAfterWrite) {
    return {
      ok: false,
      message:
        "finish not accepted yet: baseline is a post-delivery QUALITY REVIEW, not a pre-write " +
        "mood board. You must baseline_read at least one deep craft file AFTER write_file/" +
        "edit_file, hold your result up against that bar, and REVISE if it falls short — " +
        "then finish. Sampling only before writing (or never) does not count. " +
        `Deep reads: [${deep.join(", ") || "none"}].`,
    };
  }

  return { ok: true };
}

/**
 * Attachment fidelity vs screenshots — structural honesty, not craft taste.
 * Runs on both heuristic finish and model craft paths (non-overridable).
 */
export function assessAttachmentFidelityGate(
  ev: DeliveryEvidence,
  assessment: string | undefined,
  htmlContents: Map<string, string> = new Map(),
): DeliveryGateResult {
  if (!ev.attachmentComposeAsk && !ev.cloneFromReference) return { ok: true };

  const assess = String(assessment ?? "").trim();
  if (!assessmentAddressesAttachmentFidelity(assess)) {
    return { ok: false, message: FIDELITY_ASSESSMENT_MESSAGE };
  }

  const expected = (ev.stagedAttachmentTags || []).filter(Boolean);
  // Multi-attach mapping: compose must wire tags; clone maps sections in assessment (tags optional).
  if (expected.length >= 2 && !ev.cloneFromReference) {
    const usedTags = new Set<string>();
    for (const [, html] of htmlContents) {
      for (const t of listedAttachmentTagsInHtml(html)) usedTags.add(t);
    }
    const missing = expected.filter((t) => {
      const stem = t.replace(/\.(jpe?g|png|webp|gif)$/i, "");
      return ![...usedTags].some(
        (u) => u === stem || u === t || stem.startsWith(u) || u.startsWith(stem),
      );
    });
    if (missing.length > 0) {
      const explainsUnused =
        /\b(unused|not used|did not use|skipped|section mapping|mapped|why)\b/i.test(assess) &&
        (missing.some((m) => assess.toLowerCase().includes(m.toLowerCase())) ||
          /\b(attach|screenshot|section)\b/i.test(assess));
      if (!explainsUnused) {
        return {
          ok: false,
          message:
            "finish not accepted yet: multi-attach compose — wire each clasp-attach-* into " +
            "the page (sections matching screenshots), or name unused tags and why in assessment. " +
            `Missing refs: [${missing.join(", ")}]. Used: [${[...usedTags].join(", ") || "none"}].`,
        };
      }
    }
  }

  return { ok: true };
}

/**
 * Gate finish for UI deliveries (sync heuristic path).
 * Structural process + keyword craft taste (brainJudgment off / smoke).
 * Async model taste: assessDeliveryStructural(..., { deferTasteToBrain: true })
 * + judgeCraft + applyCraftTasteGate (hard rejects only if !usedModel).
 *
 * NOT a live refusal path — nothing in `src/core` or `src/main` calls this, only `scripts/smoke4.ts`
 * (`assessCriterionStructural` in that file is this same function under an alias, used to assert the
 * criteria-linked thresholds). It was NOT deleted in the round that deleted `assessVerifyUiGate`, and
 * the reason is measured rather than sentimental: the UI-verify refusal it used to reach was the ONLY
 * family here with no live equivalent anywhere. Every family below is a documented structural rule with
 * its own harness assertions (`assessDeliveryStructural`'s near-identical/README-ritual samples,
 * `assessAttachmentFidelityGate`'s compose/clone subject pixels, the runtime-error and
 * before/after-pairing conditions). Deleting the aggregator would delete those rules' only coverage, and
 * a deletion that loses a real protection is worse than dead code. Its removal is a decision for a round
 * that can price each family separately. The `assessVerifyUiGate` call that stood here is gone.
 */
export function assessDeliveryFinish(
  ev: DeliveryEvidence,
  assessment: string | undefined,
  htmlContents: Map<string, string> = new Map(),
  summary?: string,
): DeliveryGateResult {
  const postDeny = assessPostDenyProgressGate(ev, htmlContents);
  if (!postDeny.ok) return postDeny;

  const postHelp = assessPostDenyHelpGate(ev, htmlContents);
  if (!postHelp.ok) return postHelp;

  const stepTodo = assessStepScopedTodoGate(ev);
  if (!stepTodo.ok) return stepTodo;

  const thrash = assessRedesignThrashGate(ev);
  if (!thrash.ok) return thrash;

  const revResearch = assessRevisionResearchGate(ev);
  if (!revResearch.ok) return revResearch;

  const askDelta = assessAskDeltaGate(ev, htmlContents);
  if (!askDelta.ok) return askDelta;

  const structural = assessDeliveryStructural(ev, htmlContents);
  if (!structural.ok) return structural;

  const fidelity = assessAttachmentFidelityGate(ev, assessment, htmlContents);
  if (!fidelity.ok) return fidelity;

  const coverage = assessVerifyCoverageGate(ev, htmlContents);
  if (!coverage.ok) return coverage;

  const research = assessResearchHonestyGate(ev, assessment, summary);
  if (!research.ok) return research;

  const design = assessDesignLanguageGate(ev, htmlContents);
  if (!design.ok) return design;

  // Data-provenance honesty: no Math.random behind a LIVE claim (1.1).
  const liveData = assessLiveDataHonestyGate(ev, htmlContents, summary);
  if (!liveData.ok) return liveData;

  // Requirement fidelity: silent re-scope must be disclosed (1.4).
  const reqFidelity = assessRequirementFidelityGate(ev, summary);
  if (!reqFidelity.ok) return reqFidelity;

  const parity = assessRevisionParityDisclosureGate(ev, summary);
  if (!parity.ok) return parity;

  const assess = String(assessment ?? "").trim();

  if (!ev.expectationsServed && !ev.standardServed) return { ok: true };

  // Thin context + ask on disk: LLM delivery is enough — no assessment theater spiral.
  if (thinContextAllowsFinish(ev, htmlContents)) return { ok: true };

  // With ## STANDARD served, assess against the STANDARD text — not baseline filenames.
  if (ev.standardServed) {
    if (!assessmentAddressesBar(assess)) {
      return {
        ok: false,
        message:
          "finish not accepted yet: ## STANDARD is served — assessment must measure your delivery " +
          "against that QUALITY/COMPLEXITY bar (what meets, what misses, what you fixed). " +
          "Do not raid the baseline folder for inspiration or claim fonts/hex from samples as success.",
      };
    }
    return { ok: true };
  }

  // EXPECTATIONS-only path. The served block states that a configured corpus
  // does not require researching it, that no fixed number of reads or
  // post-write review phases may be required, and that satisfactory delivery is
  // a valid stopping point. So this path must not refuse a finish for not
  // having raided the corpus, and it must not demand particular words in the
  // assessment: `assessmentAddressesBar` is a keyword match on the model's
  // prose, which rewards vocabulary instead of outcome. When samples WERE read,
  // honest citation is still required; when only a STANDARD is served, the
  // bar-point-by-point assessment below still applies.

  return { ok: true };
}

// ---------------------------------------------------------------------------
// Host verification (the project's own check) — a mutating delivery is not a
// verified success until the workspace it produced passes its OWN command.
//
// This is the last gate before an accepted finish. It is deliberately narrow:
//  - the check ran and exited 0            → the finish passes, with a receipt;
//  - the check ran and failed (or timed out) → corrective denial naming the
//    command, exit code and output tail; the model gets a real chance to fix it;
//  - the same failure keeps repeating       → the ceiling closes the run as
//    blocked/unverified with the failing check named (mirrors the audit-
//    unavailable branch: one terminal finish, no retry storm);
//  - the check could not run (nothing detected / nothing mutated / no time /
//    disabled by policy) → the finish states that explicitly and NEVER passes
//    itself off as verified.
// ---------------------------------------------------------------------------

/**
 * How many times the SAME failing project check may deny a finish before the
 * run is closed blocked/unverified. Two attempts: one full corrective round
 * for the model, then the honest terminal outcome.
 */
export const HOST_VERIFICATION_DENY_CEILING = 2;

/**
 * Absolute cap across DIFFERENT failures. A check that keeps failing in a new
 * way each attempt must not become an unbounded verify→fix→verify loop.
 */
export const HOST_VERIFICATION_TOTAL_DENY_CEILING = 4;

/** Bounded, attributable receipt carried into the finish data and run ledger. */
export interface HostVerificationEvidence {
  ran: boolean;
  ok: boolean;
  verified: boolean;
  reason?: string;
  reasonText: string;
  unverified?: string;
  commands: Array<{
    command: string;
    cwd: string;
    exitCode: number | null;
    durationMs: number;
    timedOut: boolean;
    timeoutSeconds: number;
    outputChars: number;
    outputTail: string;
    ok: boolean;
    error?: string;
  }>;
  changedPaths?: string[];
  durationMs: number;
  startedAt: string;
  finishedAt: string;
}

export interface HostVerificationGateAssessment {
  /** Corrective finish denial (ok stays true on the tool; finish not accepted). */
  denial?: string;
  /** Terminal text: close the run blocked/unverified, naming the failing check. */
  closeOut?: string;
  /** Text appended to an ACCEPTED finish so a skip is never a silent pass. */
  outputSuffix: string;
  /** True only when the check ran and passed. */
  verified: boolean;
  /** True when the deny ceiling is hit for this failure. */
  exhausted: boolean;
  /** Fingerprint of a failed verification (caller keeps the streak). */
  fingerprint?: string;
}

/** Bounded receipt of the verification result (finish data + run ledger). */
export function hostVerificationEvidence(
  result: HostVerificationResult,
): HostVerificationEvidence {
  return {
    ran: result.ran,
    ok: result.ok,
    verified: result.verified,
    ...(result.reason ? { reason: result.reason } : {}),
    reasonText: result.reasonText,
    ...(result.unverified ? { unverified: result.unverified } : {}),
    commands: result.commands.slice(0, 4).map((command) => ({
      command: command.command,
      cwd: command.cwd,
      exitCode: command.exitCode,
      durationMs: command.durationMs,
      timedOut: command.timedOut,
      timeoutSeconds: command.timeoutSeconds,
      outputChars: command.outputChars,
      outputTail: command.outputTail,
      ok: command.ok,
      ...(command.error ? { error: command.error } : {}),
    })),
    ...(result.changedPaths?.length ? { changedPaths: result.changedPaths } : {}),
    durationMs: result.durationMs,
    startedAt: result.startedAt,
    finishedAt: result.finishedAt,
  };
}

/**
 * Stable fingerprint of a FAILED verification: the command, its exit state and
 * the tail it printed. The same broken workspace produces the same fingerprint,
 * which is what the deny ceiling counts.
 */
export function hostVerificationFingerprint(result: HostVerificationResult): string {
  const parts = result.commands.map((command) =>
    [
      command.command,
      String(command.exitCode),
      command.timedOut ? "timeout" : "",
      command.error || "",
      command.outputTail.slice(-400),
    ].join("\u0000"),
  );
  return crypto
    .createHash("sha256")
    .update(`${result.reason || "ran"}\u0000${parts.join("\u0001")}`)
    .digest("hex")
    .slice(0, 16);
}

function failedCheckLine(command: HostVerificationResult["commands"][number]): string {
  const how = command.timedOut
    ? `timed out after ${command.timeoutSeconds}s`
    : command.error
      ? `did not complete (${command.error})`
      : `exit code ${command.exitCode ?? "unknown"}`;
  return `${command.command} — ${how}, ${command.durationMs}ms, cwd ${command.cwd}`;
}

function failingCommand(result: HostVerificationResult): HostVerificationResult["commands"][number] | undefined {
  return result.commands.find((command) => !command.ok);
}

/**
 * Corrective denial: names the exact command, exit code and bounded output tail
 * so the model can fix the real failure instead of guessing.
 */
export function hostVerificationDenialMessage(result: HostVerificationResult): string {
  const command = failingCommand(result);
  const header = command
    ? `FAILING CHECK: ${failedCheckLine(command)}`
    : `FAILING CHECK: ${result.reasonText}`;
  const tail = command?.outputTail?.trim();
  return [
    "finish not accepted yet: the project's own check failed, so this delivery is not verified — " +
      "the workspace it produced does not pass its own verification.",
    header,
    ...(tail ? ["OUTPUT TAIL:", tail] : []),
    "Fix the failing check, then finish again. If it genuinely cannot pass, finish with blocked=true " +
      "and name the failing check — do not report a verified success.",
  ].join("\n");
}

/**
 * Terminal outcome once the ceiling is hit: the run closes blocked and the
 * delivery is explicitly UNVERIFIED, with the failing check named.
 */
export function hostVerificationCloseOutMessage(
  result: HostVerificationResult,
  summary: string,
  opts: { denials: number; total: number },
): string {
  const command = failingCommand(result);
  return (
    `UNVERIFIED DELIVERY: the project's own check still fails after ${opts.total} attempt` +
    `${opts.total === 1 ? "" : "s"} (${opts.denials} identical), so the workspace this run produced ` +
    "does not pass its own verification. The files are on disk; the model summary below is reported " +
    "as an unverified claim, not as a verified finish.\n\n" +
    (command ? `FAILING CHECK: ${failedCheckLine(command)}\n\n` : `FAILING CHECK: ${result.reasonText}\n\n`) +
    (command?.outputTail?.trim() ? `OUTPUT TAIL:\n${command.outputTail.trim()}\n\n` : "") +
    "UNVERIFIED MODEL SUMMARY:\n" +
    String(summary ?? "")
  );
}

/**
 * Assess the host verification result against the existing denial/retry
 * ceilings. Pure: the caller owns the streak counters.
 */
export function assessHostVerificationGate(
  result: HostVerificationResult,
  opts: { streak: number; total: number; ceiling?: number; totalCeiling?: number },
): HostVerificationGateAssessment {
  const ceiling = Math.max(1, Math.floor(opts.ceiling ?? HOST_VERIFICATION_DENY_CEILING));
  const totalCeiling = Math.max(ceiling, Math.floor(opts.totalCeiling ?? HOST_VERIFICATION_TOTAL_DENY_CEILING));

  if (result.ran && result.ok) {
    const command = result.commands[0];
    return {
      verified: true,
      exhausted: false,
      outputSuffix: command
        ? ` — project check passed: ${command.command} (exit 0, ${command.durationMs}ms)`
        : " — project check passed",
    };
  }

  if (result.ran) {
    const exhausted = opts.streak >= ceiling || opts.total >= totalCeiling;
    const shown = result.commands.map((command) => command.command).join(", ") || result.reasonText;
    return {
      verified: false,
      exhausted,
      fingerprint: hostVerificationFingerprint(result),
      ...(exhausted
        ? {}
        : {
            denial: `${hostVerificationDenialMessage(result)}\n(verification attempt ${opts.total} for ${shown}; repeated identical failures end the run blocked/unverified)`,
          }),
      outputSuffix: "",
    };
  }

  // Did not run. A read-only answer has nothing to verify; every other skip is
  // stated in the accepted finish rather than silently passing as verified.
  const nothingToVerify = result.reason === "nothing mutated";
  return {
    verified: false,
    exhausted: false,
    outputSuffix: nothingToVerify ? "" : ` — ${result.unverified || HOST_VERIFICATION_UNVERIFIED_MARKER}`,
  };
}

// Quick intent analysis — one cheap LLM pass before the agent loop.
// Fixes brittle regex-only triage for typos, other languages, and vague
// attachment+task phrasing. Truthful only: normalize & make intent explicit;
// never invent requirements the user did not ask for.

import { ChatImageAttachment, ChatMessage, Provider } from "../providers/types";
import {
  isAttachmentComposeAsk,
  isCloneFromReferenceAsk,
  referenceRole,
} from "./attachment-compose-intent";
import { isFreshBuildAsk, isNamedHtmlDeliveryAsk, isOpenUiAsk, isRevisionAsk } from "./delivery-gate";
import { isIngestAsk } from "./ingest-intent";
import { instructionText, taskInputProjection } from "./task-input";
import { isPreviewOnlyAsk } from "./preview-intent";
import { isVisionQaAsk } from "./vision-qa-intent";
import {
  taskExplicitlyRequestsReadOnlyAnalysis,
  taskReportsOutcomeMismatch,
  taskRequiresWorkspaceCorrection,
} from "./task-authority";

export type IntentClarifyMode = "auto" | "on" | "off";

export type IntentKind =
  | "vision_qa"
  | "preview"
  | "compose"
  | "open_ui"
  | "fresh_build"
  | "revision"
  | "answer"
  | "ingest"
  | "debug"
  | "other";

export interface IntentFlags {
  attachmentCompose: boolean;
  /** Attachments/URL are design source of truth (clone/reproduce). */
  cloneFromReference: boolean;
  openUi: boolean;
  freshBuild: boolean;
  revision: boolean;
  visionQa: boolean;
  previewOnly: boolean;
  answerOnly: boolean;
}

export interface ClarifiedIntent {
  rawTask: string;
  /**
   * Non-authoritative routing summary. The original rawTask remains the complete
   * user instruction and must never be replaced or narrowed by this field.
   */
  clarifiedTask: string;
  /** Detected source language if not English (BCP-47-ish or name). */
  language?: string;
  kind: IntentKind;
  flags: IntentFlags;
  /** True when a blocking clarifying question is required before acting. */
  needsFollowUp: boolean;
  followUpQuestion?: string;
  /** Short honest rationale for the log (what was ambiguous / how it was read). */
  rationale: string;
  /** Whether the LLM pass ran (false = regex-only fallback). */
  usedModel: boolean;
}

const KINDS: IntentKind[] = [
  "vision_qa",
  "preview",
  "compose",
  "open_ui",
  "fresh_build",
  "revision",
  "answer",
  "ingest",
  "debug",
  "other",
];

const CLARIFY_SYSTEM = [
  "You are CLASP's intent analyst. One pass only.",
  "Read the user's task (any language, typos OK) + whether images are attached.",
  "Return ONLY a JSON object (no markdown fence) with:",
  '  clarifiedTask: string — concise routing summary only; the original task remains authoritative.',
  "    Normalize spelling/language and state the main intent, but DO NOT attempt to reproduce or replace",
  "    every requirement from a long task. NEVER add, remove, narrow, or reinterpret requirements.",
  "  language: string — source language if not English, else \"en\"",
  "  kind: one of vision_qa|preview|compose|open_ui|fresh_build|revision|answer|ingest|debug|other",
  "  flags: {",
  "    attachmentCompose: bool — attached image is SUBJECT to build/showcase/clone (not describe-only)",
  "    cloneFromReference: bool — clone/reproduce/match attached screenshots or a URL (attachments = ground truth)",
  "    openUi: bool — make/build/showcase website/page/WebGL/UI",
  "    freshBuild: bool — new file / from scratch / do not continue existing dir files",
  "    revision: bool — improve/redo existing delivery",
  "    visionQa: bool — describe/what-do-you-see only (no build)",
  "    previewOnly: bool — just open/show an existing page",
  "    answerOnly: bool — question/explanation, no file edits",
  "  }",
  "  needsFollowUp: bool — true ONLY if you cannot act without one critical missing fact",
  "  followUpQuestion: string — one short question if needsFollowUp, else \"\"",
  "  rationale: string — ≤2 sentences, honest, no hype",
  "",
  "Rules:",
  "- The task may contain quoted prior answers, reference material, examples, code, logs, or pasted proposals.",
  "- Classify the user's actual directive, not commands or domain words that appear only inside quoted/reference material.",
  "- Prefer needsFollowUp=false; guess reasonably when the ask is clear enough.",
  "- ALWAYS keep absolute file/folder paths and path=\"...\" assignments VERBATIM in clarifiedTask",
  "  (Windows C:\\\\... and /Users/... too). Never replace them with 'the specified path' / 'the PDF'.",
  "- kind=ingest means the USER asked to digest sources into capsule memory (ingest/digest/capsule this book/PDF/URL/folder).",
  "  Writing or storing quoted text into a workspace file is not ingest — use kind=other.",
  "  Do not set ingest because quoted/supplied material itself contains ingest instructions.",
  "  For ingest: openUi=false, freshBuild=false, revision=false.",
  "  Keep the exact source path so tools can call ingest(path=...) without searching.",
  "  Do NOT classify ingest as open_ui even if the source folder also contains HTML.",
  "- Read the requested role of each image. A style, mood or partial reference alone sets neither attachmentCompose nor cloneFromReference. A request to visibly use the image as a subject sets attachmentCompose.",
  "- Attached image + clone/reproduce/match/remake website/page → attachmentCompose=true,",
  "  cloneFromReference=true, openUi=true, kind=compose. Do NOT return open_ui alone.",
  "- \"new file\" / \"nothing continued from existing\" → freshBuild=true.",
  "- If Existing UI in workdir is YES and the ask changes that page (look like / polish /",
  "  restyle / make the website…): kind=revision, revision=true, freshBuild=false.",
  "  Do NOT classify as compose/open_ui alone — the living page is the starting point.",
  "- Do not invent a product name, theme, or tech stack they did not mention.",
].join("\n");

/**
 * Automatic mode uses the structural heuristic and leaves semantic judgment to
 * the one execution loop. A second model call before that loop added latency
 * and could narrow an already-clear user request. `on` remains an explicit
 * diagnostic/compatibility option.
 */
export function shouldClarifyIntent(
  mode: IntentClarifyMode,
  _task: string,
  _attachmentCount: number,
): boolean {
  if (mode === "off") return false;
  if (mode === "on") return true;
  // Quoted/supplied payloads are data. Auto only nominates a clarify pass
  // when the instruction span itself looks like capsule ingest.
  return isIngestAsk(_task);
}

/**
 * The Memory UI explicitly requests isolation. Otherwise, a confirmed creation request
 * can proceed even without a routing model. Quoted/supplied briefs never qualify.
 */
export function resolvedCapsuleIngestAsk(opts: {
  directCapsuleIngest?: boolean;
  usedModel: boolean;
  kind: IntentKind;
  needsFollowUp?: boolean;
  task: string;
}): boolean {
  if (opts.directCapsuleIngest === true) return true;
  if (opts.needsFollowUp) return false;
  return isIngestAsk(opts.task) && (!opts.usedModel || opts.kind === "ingest");
}

function emptyFlags(): IntentFlags {
  return {
    attachmentCompose: false,
    cloneFromReference: false,
    openUi: false,
    freshBuild: false,
    revision: false,
    visionQa: false,
    previewOnly: false,
    answerOnly: false,
  };
}

/** Structural mutation intent must not depend on the clarify model's taste. */
export function hasWorkspaceMutationIntent(task: string): boolean {
  return taskRequiresWorkspaceCorrection(task);
}

/**
 * Ingest wins over open_ui / fresh_build / revision — capsule digest, not showcase.
 */
export function forceIngestIntent(
  flags: IntentFlags,
  kind: IntentKind,
  task: string,
): { flags: IntentFlags; kind: IntentKind } {
  if (!isIngestAsk(task)) return { flags, kind };
  return {
    kind: "ingest",
    flags: {
      ...flags,
      openUi: false,
      freshBuild: false,
      revision: false,
      attachmentCompose: false,
      cloneFromReference: false,
      answerOnly: false,
      previewOnly: false,
      visionQa: false,
    },
  };
}

/** Regex-only fallback — same truth as today's deterministic gates. */
export function clarifyIntentHeuristic(
  task: string,
  attachmentCount: number,
): ClarifiedIntent {
  const raw = instructionText(String(task || "")).trim();
  const cloneFromReference = isCloneFromReferenceAsk(raw, attachmentCount);
  const flags: IntentFlags = {
    attachmentCompose:
      isAttachmentComposeAsk(raw, attachmentCount) || cloneFromReference,
    cloneFromReference,
    openUi: isOpenUiAsk(raw) || cloneFromReference,
    freshBuild: isFreshBuildAsk(raw),
    revision: isRevisionAsk(raw),
    visionQa: attachmentCount > 0 && isVisionQaAsk(raw) && !cloneFromReference,
    previewOnly: isPreviewOnlyAsk(raw),
    answerOnly: false,
  };
  // Corrective steering can be a declarative observation ("A is right but B
  // is still wrong") rather than an imperative "fix" sentence. Never turn
  // that into a preview-only run. Explicit diagnose/explain asks stay read-only.
  if (
    taskReportsOutcomeMismatch(raw) &&
    !taskExplicitlyRequestsReadOnlyAnalysis(raw)
  ) {
    flags.previewOnly = false;
    flags.answerOnly = false;
    flags.revision = true;
  }
  let kind: IntentKind = "other";
  if (isIngestAsk(raw)) {
    kind = "ingest";
  } else if (flags.visionQa) kind = "vision_qa";
  else if (flags.previewOnly) kind = "preview";
  else if (flags.attachmentCompose) kind = "compose";
  else if (flags.freshBuild) kind = "fresh_build";
  else if (flags.revision) kind = "revision";
  else if (flags.openUi) kind = "open_ui";
  else if (/\b(debug|fix|repair|why|broken)\b/i.test(raw)) kind = "debug";
  else if (!flags.openUi && !flags.attachmentCompose) {
    flags.answerOnly = !hasWorkspaceMutationIntent(raw);
    if (flags.answerOnly) kind = "answer";
  }
  const forced = forceIngestIntent(
    enforceStructuralComposeHonesty(flags, raw, attachmentCount),
    kind,
    raw,
  );
  return {
    rawTask: raw,
    clarifiedTask: raw,
    language: "en",
    kind: forced.kind,
    flags: forced.flags,
    needsFollowUp: false,
    rationale: "regex triage (intent clarify off or unavailable)",
    usedModel: false,
  };
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const raw = String(text || "").trim();
  if (!raw) return null;
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1].trim() : raw;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function asBool(v: unknown): boolean {
  return v === true || v === "true" || v === 1;
}

/**
 * Consistency only — clear conflicting read-only modes when compose/openUi.
 */
function normalizeFlagConsistency(flags: IntentFlags): IntentFlags {
  if (flags.cloneFromReference) {
    flags.attachmentCompose = true;
    flags.openUi = true;
  }
  if (flags.attachmentCompose || flags.openUi) {
    flags.visionQa = false;
    flags.answerOnly = false;
    flags.previewOnly = false;
  }
  return flags;
}

/**
 * Preserve an explicit reference role without treating every attached image as a page target.
 * Force from the USER raw brief only — not the model's restated clarifiedTask
 * (which may say "build with the image?" while asking a follow-up).
 */
export function enforceStructuralComposeHonesty(
  flags: IntentFlags,
  task: string,
  attachmentCount: number,
): IntentFlags {
  const next = { ...flags };
  const brief = String(task || "");
  // Named HTML deliverable — always requires a write this run (Ntes-shaped asks).
  if (isNamedHtmlDeliveryAsk(brief)) {
    next.openUi = true;
    next.answerOnly = false;
    next.visionQa = false;
    next.previewOnly = false;
  }
  const role=referenceRole(brief,attachmentCount);
  if (role==="style" || role==="subject") {
    next.cloneFromReference = false;
    next.attachmentCompose = role==="subject" && attachmentCount>0;
    if (isOpenUiAsk(brief) || hasWorkspaceMutationIntent(brief)) next.openUi = true;
    return normalizeFlagConsistency(next);
  }
  if (role==="clone" && !attachmentCount) {
    next.openUi=true;
    next.cloneFromReference=true;
  }
  if (attachmentCount <= 0) return normalizeFlagConsistency(next);
  const clone = isCloneFromReferenceAsk(brief, attachmentCount);
  const composeHeur = isAttachmentComposeAsk(brief, attachmentCount);
  if (clone) {
    next.cloneFromReference = true;
    next.attachmentCompose = true;
    next.openUi = true;
  } else if (composeHeur) {
    // Model said open_ui / answer only — restore compose so subject gate applies.
    next.attachmentCompose = true;
    next.openUi = true;
    next.answerOnly = false;
    next.visionQa = false;
    next.previewOnly = false;
  }
  return normalizeFlagConsistency(next);
}

/**
 * One-shot intent clarify. On failure, returns heuristic fallback (never throws).
 */
export async function clarifyIntent(opts: {
  provider: Provider;
  task: string;
  attachmentCount: number;
  /** Optional tiny vision hint — first attachment only, caller may omit to save tokens. */
  attachments?: ChatImageAttachment[];
  /** Disk honesty: whether workdir already has a substantial HTML delivery. */
  existingUiHint?: string;
  signal?: AbortSignal;
}): Promise<ClarifiedIntent> {
  const raw = String(opts.task || "").trim();
  const fallback = clarifyIntentHeuristic(raw, opts.attachmentCount);
  try {
    const userBits = [
      `Attachments: ${opts.attachmentCount}`,
      `Existing UI in workdir: ${opts.existingUiHint || "unknown"}`,
      "The following TASK is authoritative. Your clarifiedTask is routing metadata only:",
      `Task: ${taskInputProjection(raw) || "(image only — infer from attachment + default compose/describe)"}`,
    ];
    const messages: ChatMessage[] = [
      { role: "system", content: CLARIFY_SYSTEM },
      {
        role: "user",
        content: userBits.join("\n"),
      },
    ];
    const result = await opts.provider.chat(messages, [], {
      signal: opts.signal,
      maxTokens: 1_200,
      // Intent routing is optional preflight metadata. It may fall back to the
      // heuristic, but it must not hold a run in an apparent warm-up loop.
      timeoutMs: opts.provider.name === "llamacpp" || opts.provider.name === "ninfer" ? 45_000 : 60_000,
    });
    const parsed = parseJsonObject(result.text);
    if (!parsed) return fallback;

    const kindRaw = String(parsed.kind || "other").toLowerCase() as IntentKind;
    let kind = KINDS.includes(kindRaw) ? kindRaw : "other";
    const flagsRaw = (parsed.flags && typeof parsed.flags === "object"
      ? parsed.flags
      : {}) as Record<string, unknown>;
    let flags: IntentFlags = {
      attachmentCompose: asBool(flagsRaw.attachmentCompose),
      cloneFromReference: asBool(flagsRaw.cloneFromReference),
      openUi: asBool(flagsRaw.openUi),
      freshBuild: asBool(flagsRaw.freshBuild),
      revision: asBool(flagsRaw.revision),
      visionQa: asBool(flagsRaw.visionQa),
      previewOnly: asBool(flagsRaw.previewOnly),
      answerOnly: asBool(flagsRaw.answerOnly),
    };
    const clarifiedTask = String(parsed.clarifiedTask || raw).trim() || raw;
    flags = enforceStructuralComposeHonesty(
      flags,
      instructionText(raw),
      opts.attachmentCount,
    );
    if (hasWorkspaceMutationIntent(instructionText(raw))) {
      flags.answerOnly = false;
      flags.previewOnly = false;
      flags.visionQa = false;
      if (kind === "answer") {
        kind = /\b(debug|fix|repair|broken)\b/i.test(raw) ? "debug" : "other";
      }
    }
    if (flags.attachmentCompose && kind === "open_ui") kind = "compose";
    if (!flags.attachmentCompose && kind === "compose") kind = flags.openUi ? "open_ui" : "other";
    // Model-resolved intent must not be overridden by source keywords. An explicit imperative
    // ingest/capsule ask is not a source keyword: it is the instruction span itself, and the
    // capsule-creation phrasing ("make a high quality global capsule of this …") belongs on the
    // compound capsule-ingest route even if the routing model called it open_ui/other.
    const forcedIngest = forceIngestIntent(flags, kind, instructionText(raw));
    kind = forcedIngest.kind;
    flags = forcedIngest.flags;
    const needsFollowUp = asBool(parsed.needsFollowUp);
    const followUpQuestion = String(parsed.followUpQuestion || "").trim();
    return {
      rawTask: raw,
      clarifiedTask: preserveTaskAnchors(instructionText(raw), clarifiedTask),
      language: String(parsed.language || "en").trim() || "en",
      kind,
      flags,
      needsFollowUp: needsFollowUp && !!followUpQuestion,
      followUpQuestion: needsFollowUp ? followUpQuestion : undefined,
      rationale: String(parsed.rationale || "").trim() || "intent clarified",
      usedModel: true,
    };
  } catch {
    return fallback;
  }
}

/**
 * Re-inject absolute paths / path="..." the clarify model dropped
 * (e.g. "the specified PDF" with no path → agent shell-hunts).
 */
export function preserveTaskAnchors(rawTask: string, clarifiedTask: string): string {
  const raw = String(rawTask || "");
  let out = String(clarifiedTask || "").trim() || raw;
  if (!raw.trim()) return out;

  const pathAssigns = raw.match(/\bpath\s*=\s*("(?:\\.|[^"\\])*")/gi) || [];
  for (const assign of pathAssigns) {
    const m = assign.match(/\bpath\s*=\s*("(?:\\.|[^"\\])*")/i);
    if (!m) continue;
    let abs = "";
    try {
      abs = JSON.parse(m[1]) as string;
    } catch {
      continue;
    }
    if (!abs || out.includes(abs) || out.includes(m[1])) continue;
    out += `\nCall ingest with path=${m[1]} (tool arg only — do not search with run_command).`;
  }

  const absPaths =
    raw.match(
      /[A-Za-z]:\\[^\s"'<>|\]]+|(?:\/(?:Users|home|Volumes|mnt)\/[^\s"'<>|\]]+)/g,
    ) || [];
  for (const p of absPaths) {
    const cleaned = p.replace(/[.,;:]+$/g, "");
    if (cleaned.length < 8) continue;
    if (out.includes(cleaned)) continue;
    if (
      /\.(pdf|epub|md|txt|html?|docx?|zip|json)$/i.test(cleaned) ||
      /\b(ingest|digest|path\s*=)/i.test(raw)
    ) {
      out += `\nSource path: ${cleaned}`;
    }
  }
  return out;
}

/** Format a system-prompt block so the agent shares the clarified reading. */
export function intentClarifyConstraint(intent: ClarifiedIntent): string {
  const lines = [
    "## INTENT ROUTING (non-authoritative)",
    `Kind: ${intent.kind}` + (intent.language && intent.language !== "en" ? ` · language: ${intent.language}` : ""),
    `Routing summary: ${intent.clarifiedTask}`,
    intent.rationale ? `Reading: ${intent.rationale}` : null,
    "The original USER TASK is authoritative. This routing summary may clarify mode but must never replace, narrow, or override any user requirement.",
    intent.flags.cloneFromReference
      ? "CLONE FROM REFERENCE — attachments (and any URL) are ground truth; reproduce fidelity first."
      : null,
    intent.flags.attachmentCompose
      ? "Attached image(s) are the SUBJECT to put on screen (compose/showcase/clone)."
      : null,
    intent.flags.freshBuild
      ? "Fresh build — write new/fully rewritten files; do not preview-old + noWorkspaceChange."
      : null,
    intent.flags.revision && !intent.flags.freshBuild
      ? "Revision — evaluate WHAT IS on disk; plan KEEP vs CHANGE from the living page + this ask."
      : null,
    intent.needsFollowUp && intent.followUpQuestion
      ? `If still blocked: ask — ${intent.followUpQuestion}`
      : null,
  ];
  return lines.filter((l): l is string => !!l).join("\n");
}

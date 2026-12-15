// verify_states — the COVERAGE MATRIX as a tool: three device classes × named sections ×
// interaction-reachable states, for a local artifact AND for a remote research source.
//
// WHY THIS EXISTS
//
// MEASURED in this tree before this file: `verify_ui`/`inspect_artifact` capture at most
// `wide` + `narrow`, each in at most two states (`-default` / `-revealed`); the craft verdict reads
// `selectPrimaryViewportShots(paths, 2)`; nothing enumerated SECTIONS; nothing labelled a shot with
// the section and state it shows; and nothing produced interaction-reachable evidence for a REMOTE
// source, so a research candidate could only be judged on fetched text. A judge holding
// `wide.png` + `narrow.png` cannot tell "pricing at phone width" from "hero at desktop width", and
// a section that was never captured was simply absent — silence, not a named gap.
//
// WHAT IT DOES
//
//   * viewports: `desktop` (1440×900) / `tablet` (834×1112) / `phone` (390×844) by default, with
//     the legacy `wide` / `narrow` names accepted so an older call still means what it meant.
//   * sections: each named section (a CSS selector, or a heading to resolve a selector from) is
//     captured SEPARATELY per viewport, and every returned shot carries
//     `{viewport, section, state, path}` — so "pricing at phone width" is a label, not an inference.
//   * interactions: the EXISTING action contract (`core/browser/action-contract`) drives real
//     ordered interactions — click / hover / scroll / type / press / select / waitFor — one state
//     shot per declared interaction. The result says which SUCCEEDED, which were REFUSED (with the
//     contract's own reason) and which were never attempted.
//   * honest gaps: the result carries `matrix` (requested / captured / missing, reached /
//     unreachable, attempted / succeeded / refused) and `gaps: [{reason}]`. A viewport or a section
//     that could not be captured is a NAMED gap — the `truncated` / `partialDocuments` /
//     `noteNotReached` house style from `core/tools/ingest.ts`, never silence.
//   * remote: an `http(s)` URL goes through `ctx.browsePage` — the same seam `verify_ui` uses — and
//     yields the same labels, so a research candidate can be judged on its own rendered state.
//
// ADDITIVE BY CONSTRUCTION (non-negotiable in this repo): this tool cannot refuse, gate, score or
// block anything. No finish path reads it or its output; it only writes shots and returns facts.
// Its capability is on demand, so it costs the served tool contract nothing on a turn that does not
// ask for it.
//
// REVERT PROOF: `CLASP_REVERT_VERIFY_STATES_GAPS=1` is read INSIDE `runVerifyStates` (the production
// function this tool's own check group drives, never at a call site, and in exactly one helper —
// `withGapRecord`). With it set, the same call on the same fixture loses only the ABSENCE record:
// `matrix.viewports.missing` and `matrix.sections.unreachable` lose their keys and `gaps` comes back
// empty. Capture, labels, attempts, successes and REFUSALS are untouched.
//
// MEASURED RED COUNT: **1** —
// "(d) a section that cannot be reached is a NAMED gap, in `matrix.sections.unreachable` AND in
// `gaps`", which is the assertion the group itself reddens by setting the switch around two
// side-by-side calls. Every neighbouring assertion — (a) viewports and sizes, (b) labels,
// (c) interaction reporting and the refusal comparison, (e) the remote branch, (f) refusals,
// (g) filenames, (h) not-always-served — stays green, because none of them is a claim about the gap
// record.
//
// MEASURED THE OTHER WAY TOO, and stated because the two numbers differ: with the switch set for a
// WHOLE group run, 4 of the group's 30 assertions go red (the three claims about the gap record plus
// the revert-proof assertion, whose own control arm has nothing to compare against in a permanently
// reverted world) and the other 26 stay green. `prototype/verify-states-revert.cjs` measures both
// arms and fails loudly if the numbers stop matching.
//
// The run that produced the first number is also what FOUND A DEFECT in this file: the refusal list
// used to be gated by the same switch, so a refused interaction vanished while the debug switch was
// on. The switch now covers the absence record and nothing else.

import * as fs from "fs";
import { randomUUID } from "crypto";
import { interactionEvidence, type InteractionPair } from "./registry";
import * as path from "path";
import { pathToFileURL } from "url";
import { resolveWithin } from "./fs";
import { parseActionsDetailed } from "../browser/action-contract";
import type { CapabilityDefinition } from "../kernel/capabilities";
import type {
  CaptureAction,
  CaptureActionEvidence,
  CaptureShot,
  Registry,
  ToolAuthority,
  ToolContext,
  ToolDefinition,
  ToolResult,
} from "./registry";

/** The three real device classes, widest first. */
export const VERIFY_STATE_VIEWPORTS = ["desktop", "tablet", "phone"] as const;

/**
 * Legacy names an older caller may still send. They resolve — cases never fail because a name was
 * old — but they are NOT the default: a run that asks for nothing gets the three device classes.
 */
export const LEGACY_STATE_VIEWPORTS: Record<string, string> = {
  wide: "wide",
  narrow: "narrow",
};

/**
 * `withGapRecord` — the ONE place the revert switch is read, and it is read in the production
 * function below, so the check group's own call reddens exactly the assertions that depend on the
 * gap record existing. `CLASP_REVERT_VERIFY_STATES_GAPS=1` restores the silent pre-change world:
 * capture and labels still happen, the absences are no longer written down.
 */
function withGapRecord<T>(record: () => T, fallback: T): T {
  return process.env.CLASP_REVERT_VERIFY_STATES_GAPS === "1" ? fallback : record();
}

/** `{viewport, section, state, path}` — what a judge needs to tell two shots apart. */
export interface VerifyStateShot {
  phase?: CaptureShot["phase"];
  /** State names are request IDs. False marks a failed or unattributed attempt. */
  submitted?: boolean;
  viewport: string;
  section: string;
  state: string;
  path: string;
  width: number;
  height: number;
  /** `local` (ctx.capturePage) or `remote` (ctx.browsePage). */
  via: "local" | "remote";
  note?: string;
}

/**
 * The coverage matrix. The three absence fields are optional in the TYPE as well as at runtime,
 * because `CLASP_REVERT_VERIFY_STATES_GAPS=1` really does remove them: a declared-but-required field
 * the switch deletes would be a type that lies about the pre-change world.
 */
export interface VerifyStatesMatrix {
  viewports: { requested: string[]; captured: string[]; missing?: string[] };
  sections: { requested: string[]; reached: string[]; unreachable?: string[] };
  interactions: {
    attempted: string[];
    succeeded: string[];
    refused: Array<{ id: string; reason: string }>;
  };
  /** Every absence, named. Optional for the same reason the three fields above are. */
  gaps?: Array<{ reason: string }>;
}

export interface VerifyStatesResult {
  target: string;
  via: "local" | "remote";
  shots: VerifyStateShot[];
  matrix: VerifyStatesMatrix;
  gaps: Array<{ reason: string }>;
  /** Declared interactions that were never attempted, with the reason. */
  notAttempted: Array<{ id: string; reason: string }>;
  /** The action trace of every state that was driven, verbatim from the executor, plus the label. */
  actionTrace: Array<CaptureActionEvidence & { viewport: string; section: string; stateLabel: string }>;
  /** The run's live page was not reused for these viewports, so they carry no earlier state. */
  sessionNotes: string[];
  /** Index signature so this shape fits `ToolResult.data` without a cast. */
  [key: string]: unknown;
}

interface ParsedSection {
  name: string;
  selector: string;
  heading: string;
  slug: string;
}

interface ParsedInteraction {
  id: string;
  viewport: string;
  section: string;
  state: string;
  action: CaptureAction;
}

const DEFAULT_SETTLE_MS = 2_600;
const MAX_SECTIONS = 8;
const MAX_INTERACTIONS = 12;

/** A filename fragment: `phone` + `pricing` + `hover` must survive a filesystem. */
function slugify(value: string, fallback: string): string {
  const text = String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return text || fallback;
}

/** `#pricing` / `section.pricing` / `.pricing` — a heading is resolved to a selector by the tool. */
function normalizeSelector(raw: string): string {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  if (/^[a-zA-Z][\w-]*$/.test(text)) return `#${text}`;
  return text;
}

function parseSections(raw: unknown): { sections: ParsedSection[]; rejected: string[] } {
  const rejected: string[] = [];
  if (raw === undefined || raw === null) return { sections: [], rejected };
  if (!Array.isArray(raw)) return { sections: [], rejected: ["sections must be an array of {name, selector}"] };
  const sections: ParsedSection[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, MAX_SECTIONS)) {
    if (!item || typeof item !== "object") {
      rejected.push("section must be an object with a name");
      continue;
    }
    const o = item as Record<string, unknown>;
    const name = String(o.name ?? o.section ?? "").trim();
    if (!name) {
      rejected.push("section needs a name");
      continue;
    }
    if (seen.has(name)) {
      rejected.push(`section "${name}" was declared twice; the first declaration is the one captured`);
      continue;
    }
    seen.add(name);
    sections.push({
      name,
      selector: normalizeSelector(String(o.selector ?? "")),
      heading: String(o.heading ?? "").trim(),
      slug: slugify(name, `s${sections.length + 1}`),
    });
  }
  if (Array.isArray(raw) && raw.length > MAX_SECTIONS) {
    rejected.push(`${raw.length - MAX_SECTIONS} section(s) beyond the ${MAX_SECTIONS}-section cap were not captured`);
  }
  return { sections, rejected };
}

/**
 * A section with no explicit selector still gets one: the heading it names becomes a real selector,
 * tried in order. A heading that matches nothing is a NAMED unreachable section, not a silent skip.
 */
function selectorsFor(section: ParsedSection): string[] {
  if (section.selector) return [section.selector];
  if (!section.heading) return [];
  const escaped = section.heading.replace(/["\\]/g, "\\$&");
  return [
    `#${section.heading}`,
    `[data-section="${escaped}"]`,
    `section:has(h1:text-is("${escaped}"))`,
    ...["h1", "h2", "h3"].map((tag) => `${tag}:text-is("${escaped}")`),
  ];
}

interface ParsedInteractions {
  interactions: ParsedInteraction[];
  /** Refused by the shared action contract, with its own reason. */
  refused: Array<{ id: string; reason: string }>;
}

/**
 * Interactions go through the SHARED contract, one verb at a time, so an unknown verb or a missing
 * field is refused with `action-contract.ts`'s own sentence — never coerced into a different action.
 */
function parseInteractions(raw: unknown): ParsedInteractions {
  const refused: Array<{ id: string; reason: string }> = [];
  if (raw === undefined || raw === null) return { interactions: [], refused };
  if (!Array.isArray(raw)) {
    return { interactions: [], refused: [{ id: "actions", reason: "actions must be an array of {state, type, …}" }] };
  }
  const interactions: ParsedInteraction[] = [];
  for (const [index, item] of raw.slice(0, MAX_INTERACTIONS).entries()) {
    const label = `actions[${index}]`;
    if (!item || typeof item !== "object") {
      refused.push({ id: label, reason: "action must be an object" });
      continue;
    }
    const o = item as Record<string, unknown>;
    const id = String(o.id ?? "").trim() || `#${index + 1}`;
    const parsed = parseActionsDetailed([o]);
    if (!parsed.actions.length) {
      refused.push({
        id,
        reason: parsed.rejected[0] || "action was refused by the action contract",
      });
      continue;
    }
    interactions.push({
      id,
      viewport: String(o.viewport ?? "").trim().toLowerCase(),
      section: String(o.section ?? "").trim(),
      state: slugify(String(o.state ?? o.id ?? "").trim() || "step", `step${index + 1}`),
      action: parsed.actions[0],
    });
  }
  if (Array.isArray(raw) && raw.length > MAX_INTERACTIONS) {
    refused.push({
      id: "actions",
      reason: `${raw.length - MAX_INTERACTIONS} action(s) beyond the ${MAX_INTERACTIONS}-action cap were not attempted`,
    });
  }
  return { interactions, refused };
}

/**
 * The real capture seam is Electron's, which is not loadable from a plain Node process. A caller
 * (a check, or another host) may inject the equivalent so the matrix logic is measurable without a
 * window: the injected function receives EXACTLY the options the production path receives.
 */
export interface VerifyStatesCaptureOptions {
  htmlPath: string;
  outDir: string;
  viewports: string[];
  actions: CaptureAction[];
  settleMs: number;
  sessionId: string;
}
export interface VerifyStatesBrowseOptions {
  captureShots?: boolean;
  url: string;
  outDir: string;
  viewports: string[];
  actions: CaptureAction[];
  settleMs: number;
  sessionId: string;
  focus: string;
}

export interface VerifyStatesOptions {
  isAvailable?: () => boolean;
  /** Injected capture for the LOCAL branch; defaults to `ctx.capturePage`. */
  capturePage?: (opts: VerifyStatesCaptureOptions) => Promise<CaptureShot[] | { shots: CaptureShot[]; actionTrace?: CaptureActionEvidence[]; actionPairs?: InteractionPair[]; session?: { note?: string } }>;
  /** Injected browse for the REMOTE branch; defaults to `ctx.browsePage`. */
  browsePage?: (opts: VerifyStatesBrowseOptions) => Promise<{
    shots: CaptureShot[];
    actionTrace?: CaptureActionEvidence[];
    actionPairs?: InteractionPair[];
    statusCode?: number;
    refusedActions?: string[];
    focusHit?: boolean;
    documentSections?: Array<{ id: string; heading: string; kind: string; chars: number }>;
    session?: { note?: string };
  }>;
}

/** What the local and remote branches actually do, behind one call shape. */
interface PassResult {
  pairs: InteractionPair[];
  shots: CaptureShot[];
  trace: CaptureActionEvidence[];
  refused: string[];
  sessionNote?: string;
  /** Remote only: whether the section's own focus locator landed. */
  focusHit?: boolean;
  /** Remote only: the rendered section list, when the page exposed one. */
  documentSections?: string[];
}

function normalizeCapture(raw: CaptureShot[] | { shots: CaptureShot[]; actionTrace?: CaptureActionEvidence[]; actionPairs?: InteractionPair[]; session?: { note?: string } }): PassResult {
  if (Array.isArray(raw)) return { shots: raw, trace: [], refused: [], pairs: [] };
  return {
    pairs: raw?.actionPairs || [],
    shots: Array.isArray(raw?.shots) ? raw.shots : [],
    trace: Array.isArray(raw?.actionTrace) ? raw.actionTrace : [],
    refused: [],
    sessionNote: raw?.session?.note,
  };
}

/**
 * The engine's own name for the file it wrote, or "" when that name adds nothing to the label.
 *
 * `desktop.png` (no declared actions) and `desktop-default.png` (declared actions, shot taken before
 * them) both describe the FIRST capture of that state — the second suffix is the engine's way of
 * saying "actions were declared", and the state label already says which state this is, so repeating
 * it would turn `desktop-hero-hover-hero-default.png` into a filename that reads like a mistake. The
 * dark-frame retry (`desktop-later.png`) is a genuinely different observation and keeps its word.
 */
function shotKind(fileName: string): string {
  const stem = path.basename(fileName, path.extname(fileName));
  const cut = stem.lastIndexOf("-");
  const kind = cut > 0 ? stem.slice(cut + 1) : "";
  return kind === "default" ? "" : kind;
}

/**
 * Label a shot on disk as `<viewport>-<section>-<state>[-<engine-kind>].png`, in place, and return
 * the shot with the labelled path. The leading token is what `render-evidence-refs.viewportOf` reads
 * (`desktop` / `tablet` / `phone` first, `wide` / `narrow` second), so a labelled shot is found by
 * the existing resolver — the judge keeps seeing these pixels without any change to the Lead's file.
 *
 * A collision is possible (`desktop.png` and `desktop-later.png`), so a taken name gets a suffix
 * instead of overwriting another state's evidence.
 */
function labelShotOnDisk(shot: CaptureShot, dir: string, viewport: string, sectionSlug: string, state: string): { path: string; note?: string } {
  const original = String(shot.path || "");
  const kind = shotKind(original);
  const stem = `${viewport}-${sectionSlug}-${state}${kind ? `-${kind}` : ""}`;
  let target = path.join(dir, `${stem}.png`);
  for (let n = 2; fs.existsSync(target) && n < 12; n += 1) {
    target = path.join(dir, `${stem}-${n}.png`);
  }
  let note = shot.note;
  if (!original) return { path: target, note };
  try {
    if (path.resolve(original) !== path.resolve(target) && fs.existsSync(original)) {
      fs.renameSync(original, target);
      note = [note, `relabelled from ${path.basename(original)}`].filter(Boolean).join("; ");
    }
  } catch {
    // A rename that cannot happen is reported by the shot's own path, not hidden: keep the original.
    return { path: original, note };
  }
  return { path: target, note };
}

interface MatrixState {
  requestedViewports: string[];
  requestedSections: string[];
  capturedViewports: Set<string>;
  reachedSections: Set<string>;
  attempted: string[];
  succeeded: string[];
  /**
   * Interactions that were declared, attempted, and did NOT run — refused by the shared action
   * contract, or reported by the executor as having failed.
   *
   * THIS IS NOT THE GAP RECORD, and the distinction is a fix rather than a nuance: the first version
   * of this tool gated this list with the same `CLASP_REVERT_VERIFY_STATES_GAPS` switch, so with the
   * switch on the matrix reported NO refusals at all — an asserted return value that depends on a
   * debug switch, which is exactly the shape the additive doctrine forbids. MEASURED by
   * `prototype/verify-states-revert.cjs` before the split: 6 red assertions instead of 1. A refusal
   * is a result; only the ABSENCE RECORD is revertible.
   */
  refused: Array<{ id: string; reason: string }>;
  /** The absences: unreached sections, uncaptured viewports, unseen interactions. Switch-gated. */
  gaps: string[];
}

/**
 * The production function: everything `verify_states` does, with the capture seam injectable so the
 * coverage matrix is measurable without an Electron window. It NEVER throws — every exit is a
 * `{ok:false,error}` or a fact list.
 */
export async function runVerifyStates(
  args: Record<string, unknown>,
  ctx: ToolContext,
  opts?: VerifyStatesOptions,
): Promise<ToolResult> {  const state: MatrixState = {
    requestedViewports: [],
    requestedSections: [],
    capturedViewports: new Set(),
    reachedSections: new Set(),
    attempted: [],
    succeeded: [],
    refused: [],
    gaps: [],
  };
  const shots: VerifyStateShot[] = [];
  const notAttempted: Array<{ id: string; reason: string }> = [];
  const actionTrace: Array<CaptureActionEvidence & { viewport: string; section: string; stateLabel: string }> = [];
  const sessionNotes: string[] = [];

  // ── the target: a project file, or a remote source ────────────────────────────────────────────
  const rawTarget = String(args.path ?? args.url ?? "").trim();
  const isUrl = /^https?:\/\//i.test(rawTarget);
  const via: "local" | "remote" = isUrl ? "remote" : "local";
  if (!rawTarget) {
    return { ok: false, output: "", error: "verify_states needs a path (project HTML) or a url (research source)" };
  }
  let absTarget = rawTarget;
  if (!isUrl) {
    try {
      absTarget = resolveWithin(ctx.root, rawTarget);
    } catch (error) {
      return { ok: false, output: "", error: error instanceof Error ? error.message : String(error) };
    }
    // BEFORE capturing anything: a missing artifact is a refusal with the path in it, not an empty
    // success and not a half-written shot directory.
    let present = false;
    try {
      present = fs.existsSync(absTarget) && fs.statSync(absTarget).isFile();
    } catch {
      present = false;
    }
    if (!present) {
      return { ok: false, output: "", error: `file not found: ${rawTarget}` };
    }
  }

  const captureLocal = opts?.capturePage ?? ctx.capturePage;
  const browseRemote = opts?.browsePage ?? ctx.browsePage;
  if (via === "local" && !captureLocal) {
    return { ok: false, output: "", error: "verify_states on a local artifact requires the render adapter" };
  }
  if (via === "remote" && !browseRemote) {
    return { ok: false, output: "", error: "verify_states on a url requires the persistent browser adapter" };
  }

  // ── (b) the sections, and (c) the interactions ────────────────────────────────────────────────
  const { sections, rejected: sectionRejects } = parseSections(args.sections);
  const { interactions, refused: interactionRejects } = parseInteractions(args.actions);
  state.refused.push(...interactionRejects);
  for (const reason of sectionRejects) state.gaps.push(reason);

  // ── (a) the viewports ─────────────────────────────────────────────────────────────────────────
  const requestedRaw = Array.isArray(args.viewports) ? (args.viewports as unknown[]).map((v) => String(v).trim().toLowerCase()) : [];
  const requested = requestedRaw.length ? requestedRaw : [...VERIFY_STATE_VIEWPORTS];
  const viewports: string[] = [];
  for (const name of requested) {
    if (!name) continue;
    if ((VERIFY_STATE_VIEWPORTS as readonly string[]).includes(name)) {
      if (!viewports.includes(name)) viewports.push(name);
      continue;
    }
    const legacy = LEGACY_STATE_VIEWPORTS[name];
    if (legacy) {
      if (!viewports.includes(legacy)) viewports.push(legacy);
      continue;
    }
    // (d) An unknown name is a NAMED gap. It must never fall through to a silent `wide` capture:
    // `capture-html.ts` resolves an unknown viewport to `wide`, so silence here would return a
    // 1280×800 shot labelled as a device class that was never asked for.
    state.gaps.push(`viewport "${name}" is not one of desktop|tablet|phone|wide|narrow; it was not captured`);
  }
  if (!viewports.length) {
    return {
      ok: false,
      output: "",
      error: `no usable viewport in ${JSON.stringify(requestedRaw)}; use desktop|tablet|phone (or the legacy wide|narrow)`,
    };
  }
  state.requestedViewports = [...viewports];
  const listedSections: ParsedSection[] = sections.length
    ? sections
    : [{ name: "page", selector: "", heading: "", slug: "page" }];
  state.requestedSections = listedSections.map((section) => section.name);

  const settleMs = typeof args.settleMs === "number" && Number.isFinite(args.settleMs)
    ? Math.max(0, Math.min(30_000, args.settleMs))
    : DEFAULT_SETTLE_MS;

  const outBase = path.join(ctx.root, ".clasp", "shots", ctx.runId, "states", randomUUID());
  // Keep the frame within the render evidence resolver's depth limit, even for long labels.
  let passNumber = 0;
  const passDir = () => path.join(outBase, String(++passNumber).padStart(4, "0"));
  const effects = interactionEvidence([], [], interactionRejects.map(r => r.reason));

  /**
   * One capture pass.
   *
   * `probe: true` asks the page whether the section can be REACHED without producing evidence: the
   * scroll is declared (so the executor's hit-test is the answer) and every shot it wrote is removed
   * again, so nothing lands on disk under a state name and no shot is labelled from it. That is what
   * keeps "reached" a measured fact while the UNTOUCHED state of the section still declares no
   * action at all — and therefore still carries the engine's plain `<viewport>` filename.
   */
  const localPass = async (
    viewport: string,
    section: ParsedSection,
    stateName: string,
    actions: CaptureAction[],
    focus: string,
    probe = false,
  ): Promise<PassResult> => {
    const dir = passDir();
    fs.mkdirSync(dir, { recursive: true });
    // `focus` is the local arm's unused parameter: the local renderer reaches a section with a
    // declared `scroll` action (declared by the caller), while `browsePage` takes a locator.
    void focus;
    const raw = await captureLocal!({
      htmlPath: absTarget,
      outDir: dir,
      viewports: [viewport],
      actions,
      settleMs,
      sessionId: ctx.runId,
    });
    const pass = normalizeCapture(raw);
    if (!probe) return pass;
    for (const shot of pass.shots) {
      try {
        if (shot.path && fs.existsSync(shot.path)) fs.rmSync(shot.path, { force: true });
      } catch {
        /* best-effort: the probe result is the trace, not the file */
      }
    }
    try {
      fs.rmdirSync(dir);
    } catch {
      /* a non-empty directory is left alone rather than force-deleted */
    }
    return { ...pass, shots: [] };
  };

  const remotePass = async (
    viewport: string,
    section: ParsedSection,
    stateName: string,
    actions: CaptureAction[],
    focus: string,
    probe = false,
  ): Promise<PassResult> => {
    const dir = passDir();
    fs.mkdirSync(dir, { recursive: true });
    // A declared `waitFor` accompanies every remote pass so the browser seam can tell this call
    // CONTINUES the run's live page from a bare re-read — without it the session layer reloads.
    const declared: CaptureAction[] = [{ type: "waitFor", selector: focus || "body", timeoutMs: 1_500 }, ...actions];
    const result = await browseRemote!({
      url: absTarget,
      outDir: dir,
      viewports: [viewport],
      actions: declared,
      captureShots: !probe,
      settleMs,
      sessionId: ctx.runId,
      focus,
    });
    if (result.statusCode && result.statusCode >= 400) throw new Error("HTTP " + result.statusCode);
    const pass: PassResult = {
      pairs: result?.actionPairs || [],
      shots: Array.isArray(result?.shots) ? result.shots : [],
      trace: Array.isArray(result?.actionTrace) ? result.actionTrace : [],
      refused: Array.isArray(result?.refusedActions) ? result.refusedActions.map(String) : [],
      sessionNote: result?.session?.note,
      focusHit: result?.focusHit,
      documentSections: (result?.documentSections || []).map((entry) => String(entry.heading || entry.id || "")).filter(Boolean),
    };
    if (!probe) return pass;
    for (const shot of pass.shots) {
      try {
        if (shot.path && fs.existsSync(shot.path)) fs.rmSync(shot.path, { force: true });
      } catch {
        /* best-effort */
      }
    }
    try {
      fs.rmdirSync(dir);
    } catch {
      /* leave a non-empty directory alone */
    }
    return { ...pass, shots: [] };
  };

  const runPass = via === "local" ? localPass : remotePass;

  for (const viewport of viewports) {
    let capturedThisViewport = false;
    for (const section of listedSections) {
      const selectors = selectorsFor(section);
      let sectionReached = false;
      let reachSelector = "";

      if (!selectors.length && section.name !== "page") {
        // No selector and no heading: nothing addresses this section. NAMED, not skipped.
        state.gaps.push(
          `section "${section.name}" was requested with neither a selector nor a heading, so nothing on the page addresses it and no shot was taken`,
        );
        continue;
      }

      const sectionInteractions = interactions.filter((entry) => {
        const bySection = entry.section ? entry.section === section.name : true;
        return bySection && (entry.viewport ? entry.viewport === viewport : true);
      });

      for (const selector of selectors.length ? selectors : [""]) {
        /**
         * ── is this section REACHABLE at this viewport? ────────────────────────────────────────
         *
         * A probe pass: the section's own scroll is declared so the executor's hit-test is the
         * answer, and the shots it wrote are removed again — no evidence is labelled from a probe.
         * The local arm reads the scroll's `ok`; the remote arm reads `browsePage`'s own `focusHit`,
         * which is the rendered hit-test for the same locator.
         */
        let probe: PassResult | null = null;
        if (selector || via === "remote") {
          try {
            probe = await runPass(viewport, section, "reach-probe", [{ type: "scroll", selector: selector || "body" }], selector, true);
          } catch {
            probe = null;
          }
        }
        const scrollTrace = probe?.trace.find((entry) => entry.type === "scroll");
        const reachOk = via === "remote"
          ? probe !== null && (!selector || probe.focusHit === true)
          : !selector || (scrollTrace?.ok === true && scrollTrace.state?.inViewport !== false);

        if (!reachOk && selectors.length > 1) continue; // try the next locator for this heading
        // The named gap for an unreachable section is reported ONCE, after the loop, with every
        // locator that was tried — so a heading with four candidate selectors cannot produce four
        // near-identical gap lines.
        if (!reachOk) break;

        // ── the UNTOUCHED state of this section, captured with NO declared action ─────────────
        let base: PassResult;
        try {
          // Local captures reset the window to the top, even after a reach probe.
          const reach: CaptureAction[] = via === "local" && selector ? [{ type: "scroll", selector }] : [];
          base = await runPass(viewport, section, "default", reach, selector);
          if (reach.length && (!base.trace[0]?.ok || base.trace[0].state?.inViewport === false)) continue;
          if (via === "remote" && selector && base.focusHit !== true) continue;
        } catch (error) {
          state.gaps.push(
            `section "${section.name}" at ${viewport} could not be captured: ${error instanceof Error ? error.message : String(error)}`,
          );
          continue;
        }
        for (const shot of base.shots) {
          if (shot.phase === "before-actions" || !shot.path || !fs.existsSync(shot.path)) continue;
          sectionReached = true;
          reachSelector = selector;
          const labelled = labelShotOnDisk(shot, path.dirname(shot.path || path.join(outBase, "x")), viewport, section.slug, "default");
          shots.push({
            viewport,
            section: section.name,
            state: "default",
            path: labelled.path,
            width: shot.width,
            height: shot.height,
            via,
            ...(labelled.note ? { note: labelled.note } : {}),
          });
          capturedThisViewport = true;
        }
        if (base.sessionNote && !sessionNotes.includes(base.sessionNote)) sessionNotes.push(base.sessionNote);
        if (sectionReached) break;
      }

      if (!sectionReached) {
        const why = via === "remote"
          ? `the source rendered no element for ${selectors.length ? selectors.map((s) => JSON.stringify(s)).join(" / ") : "this section"}`
          : `the artifact has no element for ${selectors.length ? selectors.map((s) => JSON.stringify(s)).join(" / ") : "this section"}`;
        state.gaps.push(`section "${section.name}" was NOT reached at ${viewport}: ${why}`);
        continue;
      }
      state.reachedSections.add(section.name);

      // ── (c) one state per declared interaction, in declaration order ────────────────────────
      for (const entry of sectionInteractions) {
        const id = `${viewport}/${section.name}/${entry.id}`;
        state.attempted.push(id);
        const actions: CaptureAction[] = [];
        if (reachSelector) actions.push({ type: "scroll", selector: reachSelector, why: "reach the section before this interaction" });
        actions.push(entry.action);
        let pass: PassResult;
        try {
          pass = await runPass(viewport, section, entry.state, actions, reachSelector);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          if (entry.action.type !== "waitFor") { effects.requested++; effects.missing++; }
          state.refused.push({ id, reason });
          state.gaps.push(`interaction "${id}" was declared, attempted, and FAILED: ${reason}`);
          continue;
        }
        const expected = via === "remote" ? [{type: "waitFor", selector: reachSelector || "body"}, ...actions] : actions;
        const aligned = pass.trace.length === expected.length && pass.trace.every((step, index) =>
          step.type === expected[index].type && String(step.selector || "").trim() === String(expected[index].selector || "").trim());
        const own = aligned ? pass.trace.at(-1) : undefined;
        const ready = aligned && pass.trace.slice(0, -1).every(t => t.ok && t.state?.inViewport !== false);
        const submitted = ready && !!own?.ok && !pass.refused.length && own.state?.outcome !== "refused" &&
          (entry.action.type === "waitFor" || own.state?.actionSubmitted !== false);
        if (entry.action.type !== "waitFor") {
          effects.requested++;
          if (!aligned) {
            if (pass.trace.length < expected.length) effects.missing++;
            else effects.unaligned++;
          } else if (submitted) {
            effects.submitted++;
            effects.observedChanges += interactionEvidence([entry.action], [own!]).observedChanges;
          } else if (own?.ok !== true) effects.failed++;
          else effects.unaligned++;
        }
        effects.refused += pass.refused.length;
        // `runActions` emits exactly one trace entry per submitted action; a trace that came back
        // shorter is itself a fact, not something to paper over.
        if (!aligned) {
          state.gaps.push(
            `interaction "${id}" has an incomplete or mismatched trace (${pass.trace.length} / ${expected.length})`,
          );
        }
        for (const trace of pass.trace) {
          actionTrace.push({
            type: trace.type,
            selector: String(trace.selector || ""),
            ok: trace.ok === true,
            viewport,
            section: section.name,
            // The label this step produced — never folded into `state`, which belongs to the
            // executor's own element evidence (`readElementState`).
            stateLabel: entry.state,
            ...(trace.state ? { state: trace.state } : {}),
            ...(trace.error ? { error: trace.error } : {}),
          });
        }
        for (const reason of pass.refused) state.refused.push({ id, reason });
        if (own && own.ok !== true) {
          const refusedNote = (own.state || {}) as { refused?: unknown };
          const detail = own.error || String(refusedNote.refused || "the executor reported it did not run");
          state.refused.push({ id, reason: detail });
        } else if (submitted) {
          state.succeeded.push(id);
        } else if (!pass.refused.length) {
          state.gaps.push(`interaction "${id}" could not be attributed to the requested control`);
        }
        const renamed = new Map<string,string>();
        for (const shot of pass.shots) {
          if (!shot.path || !fs.existsSync(shot.path)) continue;
          const label = shot.phase === "before-actions" ? "before-" + entry.state :
            !submitted ? "attempt-" + entry.state : entry.state;
          const labelled = labelShotOnDisk(shot, path.dirname(shot.path), viewport, section.slug, label);
          renamed.set(shot.path, labelled.path);
          shots.push({
            viewport,
            section: section.name,
            state: shot.phase === "before-actions" ? label : entry.state,
            ...(shot.phase !== "before-actions" ? {submitted} : {}),
            phase: shot.phase,
            path: labelled.path,
            width: shot.width,
            height: shot.height,
            via,
            ...(labelled.note ? { note: labelled.note } : {}),
          });
          capturedThisViewport = true;
        }
        if (!pass.shots.some(s => s.phase !== "before-actions" && renamed.has(s.path)))
          state.gaps.push(`interaction "${id}" has no post-action frame`);
        for (const pair of pass.pairs) effects.pairs.push({...pair,
          beforePath: renamed.get(pair.beforePath) || pair.beforePath,
          afterPath: renamed.get(pair.afterPath) || pair.afterPath});
        if (pass.sessionNote && !sessionNotes.includes(pass.sessionNote)) sessionNotes.push(pass.sessionNote);
      }
    }

    if (capturedThisViewport) {
      state.capturedViewports.add(viewport);
    } else {
      state.gaps.push(`viewport ${viewport} produced no shot at all`);
    }
  }

  // Declared interactions outside every captured viewport/section are NAMED as never attempted.
  for (const entry of interactions) {
    const covered = state.attempted.some((id) => id.endsWith(`/${entry.id}`)) || state.refused.some((refusal) => refusal.id.endsWith(`/${entry.id}`));
    if (covered) continue;
    const reason = entry.section && !state.requestedSections.includes(entry.section)
      ? `its section "${entry.section}" is not one of the requested sections`
      : entry.viewport && !state.requestedViewports.includes(entry.viewport)
        ? `its viewport "${entry.viewport}" is not one of the requested viewports`
        : "the section it belongs to was not reached, so the interaction could not be run";
    notAttempted.push({ id: entry.id, reason });
  }

  if (!shots.length) {
    return {
      ok: false,
      output: "",
      error:
        `verify_states captured nothing for ${rawTarget}: no requested viewport/section combination produced a shot ` +
        `(${state.gaps.join("; ") || "the capture seam returned no shots"})`,
      data: { matrix: buildMatrix(state), gaps: state.gaps.map((reason) => ({ reason })) },
    };
  }

  const matrix = buildMatrix(state);
  const gaps: Array<{ reason: string }> = matrix.gaps || [];
  const data: VerifyStatesResult = {
    interactionEvidence: effects,
    renderCaptured: shots.length > 0,
    target: rawTarget,
    via,
    shots,
    matrix,
    gaps,
    notAttempted,
    actionTrace,
    sessionNotes,
  };
  return {
    ok: true,
    output: renderVerifyStatesOutput({ target: rawTarget, via, shots, matrix, notAttempted, sessionNotes, settleMs }),
    data,
  };
}

/**
 * The matrix. Under `CLASP_REVERT_VERIFY_STATES_GAPS=1` the three ABSENCE fields come back without
 * their keys — a matrix that reports `requested` and `captured` and stays silent about `missing` is
 * the pre-change world, and the check group's (d) assertion is what catches it.
 */
function buildMatrix(state: MatrixState): VerifyStatesMatrix {
  const captured = [...state.capturedViewports];
  const viewports: VerifyStatesMatrix["viewports"] = {
    requested: [...state.requestedViewports],
    captured,
    missing: withGapRecord(
      () => state.requestedViewports.filter((viewport) => !state.capturedViewports.has(viewport)),
      undefined,
    ),
  };
  const sections: VerifyStatesMatrix["sections"] = {
    requested: [...state.requestedSections],
    reached: [...state.reachedSections],
    unreachable: withGapRecord(
      () => state.requestedSections.filter((name) => !state.reachedSections.has(name)),
      undefined,
    ),
  };
  const interactions: VerifyStatesMatrix["interactions"] = {
    attempted: [...state.attempted],
    succeeded: [...state.succeeded],
    // NOT switch-gated: a refused interaction is a result the caller asked for, never an absence.
    refused: [...state.refused],
  };
  const gaps: Array<{ reason: string }> = withGapRecord(
    () => [...new Set(state.gaps)].map((reason) => ({ reason })),
    [],
  );
  return { viewports, sections, interactions, gaps };
}

/** House style of `ingest.ts`: what was captured, then the matrix, then the absences, stated. */
function renderVerifyStatesOutput(input: {
  target: string;
  via: "local" | "remote";
  shots: VerifyStateShot[];
  matrix: VerifyStatesMatrix;
  notAttempted: Array<{ id: string; reason: string }>;
  sessionNotes: string[];
  settleMs: number;
}): string {
  const { target, via, shots, matrix, notAttempted, sessionNotes, settleMs } = input;
  const head =
    `STATE MATRIX: ${shots.length} labelled shot(s) of ${target} via ${via === "remote" ? "the live browser (ctx.browsePage)" : "the artifact renderer (ctx.capturePage)"}, ` +
    `${input.settleMs}ms settle after each load.`;
  const lines = shots.map(
    (shot) => `- ${shot.viewport} / ${shot.section} / ${shot.state}${shot.submitted === false ? " (attempt only, submission unconfirmed)" : ""}: ${shot.path} (${shot.width}×${shot.height})`,
  );
  const matrixBlock = [
    "MATRIX:",
    `  viewports: requested ${matrix.viewports.requested.join(", ") || "none"}; captured ${matrix.viewports.captured.join(", ") || "none"}; ` +
      `MISSING ${(matrix.viewports.missing || []).join(", ") || "none"}`,
    `  sections: requested ${matrix.sections.requested.join(", ") || "none"}; reached ${matrix.sections.reached.join(", ") || "none"}; ` +
      `UNREACHABLE ${(matrix.sections.unreachable || []).join(", ") || "none"}`,
    `  interactions: attempted ${matrix.interactions.attempted.length}; submitted ${matrix.interactions.succeeded.length} (effect unassessed); ` +
      `refused ${matrix.interactions.refused.length}`,
  ].join("\n");
  const refusedBlock = matrix.interactions.refused.length
    ? "REFUSED INTERACTIONS (declared, attempted, not run — fix and retry if they matter):\n" +
      matrix.interactions.refused.map((entry) => `- ${entry.id}: ${entry.reason}`).join("\n")
    : "REFUSED INTERACTIONS: none.";
  const notAttemptedBlock = notAttempted.length
    ? "NOT ATTEMPTED (declared, never run):\n" + notAttempted.map((entry) => `- ${entry.id}: ${entry.reason}`).join("\n")
    : "";
  const gapsBlock = (matrix.gaps || []).length
    ? "GAPS (named, not silent):\n" + (matrix.gaps || []).map((gap) => `- ${gap.reason}`).join("\n")
    : "GAPS: none — every requested viewport and section produced a shot.";
  const sessionBlock = sessionNotes.length ? `SESSION: ${sessionNotes.join(" ")}` : "";
  return [
    head,
    lines.join("\n"),
    matrixBlock,
    refusedBlock,
    notAttemptedBlock,
    gapsBlock,
    sessionBlock,
    "State names identify the requested interactions. Check the trace for submission and inspect " +
      "the frames for the intended effect. A change alone cannot establish that an interaction worked.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

// ── the model-facing contract ───────────────────────────────────────────────────────────────────

const ACTION_ITEM_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", description: "short name for this state, used in the shot's filename and in the result" },
    viewport: { type: "string", description: "restrict this interaction to one viewport; omit for all of them" },
    section: { type: "string", description: "the name of the section this interaction belongs to; omit for every section" },
    state: { type: "string", description: "label for the resulting shot (default: id)" },
    type: {
      type: "string",
      enum: ["click", "scroll", "hover", "type", "press", "select", "waitFor"],
      description:
        "click | scroll | hover | type (enter text) | press (a key) | select (choose an option) | waitFor (wait for a selector or untilText)",
    },
    selector: { type: "string", description: "CSS selector (optional for press, and for waitFor when untilText is given)" },
    text: { type: "string", description: "type: the text to enter" },
    key: { type: "string", description: 'press: key to send, e.g. "Enter", "Escape", "Tab"' },
    value: { type: "string", description: "select: the option value to choose" },
    untilText: { type: "string", description: "waitFor: wait until the page contains this text" },
    timeoutMs: { type: "integer", description: "waitFor: how long to allow, default 5000" },
    why: { type: "string", description: "why this state is worth a shot" },
  },
  /**
   * `type` is REQUIRED, and MEASURED rather than assumed: without it the schema accepted
   * `{"selector":"#hero"}` and the call reached the handler, where it produced a refusal derived
   * from the action contract instead of a schema refusal naming the missing field. The action verbs
   * are not guessable — `verify_ui`'s own schema makes the same demand — so the call is refused
   * before it runs, with the field named.
   */
  required: ["type"],
} as const;

export const VERIFY_STATES_DESCRIPTION =
  "Capture a real coverage matrix instead of one picture: three device classes (desktop 1440x900, " +
  "tablet 834x1112, phone 390x844) times named SECTIONS times interaction-reachable STATES. " +
  "Works on a project HTML artifact and on an http(s) source, so a research candidate is judged on " +
  "its own rendered states rather than on fetched text alone. Every returned shot is labelled " +
  "{viewport, section, state, path} — \"pricing at phone width\" and \"hero at desktop width\" stop " +
  "being the same evidence. Interactions are the same ordered, real verbs as inspect_artifact " +
  "(click/hover/scroll/type/press/select/waitFor through the shared action contract), one state shot " +
  "each; the result states which succeeded, which were refused and why, and which were never " +
  "attempted. The result carries a matrix (viewports requested/captured/missing, sections " +
  "requested/reached/unreachable, interactions attempted/succeeded/refused) and gaps[{reason}]: a " +
  "viewport or section that could not be captured is a NAMED gap, never silence. Advice only — it " +
  "gates, scores and blocks nothing.";

export function verifyStatesToolDefinition(opts?: VerifyStatesOptions): ToolDefinition {
  return {
    name: "verify_states",
    availability: opts?.isAvailable,
    description: VERIFY_STATES_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "project-relative HTML artifact to capture (default: the workspace's index.html)",
        },
        url: {
          type: "string",
          description:
            "an http(s) source to capture in the live browser instead of a local file (a research " +
            "candidate). Alias of `path` for a URL; `path` wins if both are given.",
        },
        viewports: {
          type: "array",
          items: { type: "string" },
          description:
            "subset of desktop | tablet | phone (the legacy wide | narrow still resolve). Default: all three device classes.",
        },
        sections: {
          type: "array",
          maxItems: 8,
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "how this section is named in the shot label and the result" },
              selector: { type: "string", description: "CSS selector that reaches this section (e.g. \"#pricing\", \".hero\")" },
              heading: { type: "string", description: "visible heading text, when no selector is known; resolved to one" },
            },
            required: ["name"],
          },
          description:
            "named sections to capture separately at every viewport. Omit for one whole-page section. " +
            "Each REACHABLE one is captured; one that cannot be reached is named in the result's gaps.",
        },
        actions: {
          type: "array",
          maxItems: 12,
          items: ACTION_ITEM_SCHEMA,
          description:
            "ordered interactions, one shot per state, over the same verbs and refusal rules as " +
            "inspect_artifact. `section`/`viewport` scope a step; an unknown verb or a missing field is " +
            "refused with the contract's reason, never coerced into a different action.",
        },
        settleMs: {
          type: "integer",
          minimum: 0,
          maximum: 30000,
          description: "real wait after load/font readiness before each capture (default 2600ms)",
        },
      },
      required: [],
    },
    handler: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
      try {
        return await runVerifyStates(args, ctx, opts);
      } catch (error) {
        // Never throws into the run: the handler's own failure is a refusal with its reason.
        return {
          ok: false,
          output: "",
          error: `verify_states failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },
    toolsets: ["core"],
    tier: "read" as const,
    semantics: {
      purpose: VERIFY_STATES_DESCRIPTION,
      prerequisites: ["a local HTML artifact, or an http(s) source the live browser can reach"],
      authority: ["read"] as ToolAuthority[],
      // The declared vocabulary is closed (`render | browser-state | document | tool`): the
      // interactions this tool drives are reported as `browser-state`, which is what the executor's
      // own action trace is, rather than inventing a kind the evidence adapters do not list.
      evidenceType: ["render", "browser-state"],
      sideEffects: ["none"],
      resultShape:
        "{shots[{viewport, section, state, path}], matrix{viewports{requested,captured,missing}, sections{requested,reached,unreachable}, interactions{attempted,succeeded,refused}}, gaps[{reason}], notAttempted[], actionTrace[]} — evidence only",
    },
  };
}

/**
 * Registration seam for the `verify-states` capability.
 *
 * The tool is registered WHEN THE CAPABILITY ACTIVATES and removed when its lease is released,
 * which is what keeps it off the served contract of a run that never asks for a matrix. A caller may
 * inject the capture seams (`opts.capturePage` / `opts.browsePage`) instead of relying on the
 * Electron context, which is what makes the tool measurable off the harness.
 */
export function registerVerifyStatesTool(
  registry: Registry,
  opts?: VerifyStatesOptions,
): void {
  registry.register(verifyStatesToolDefinition(opts), { owner: "core" });
}

// ── the capability manifest (the Lead wires this into `capabilities.ts`) ─────────────────────────

export const verifyStatesCapability: CapabilityDefinition = {
  manifest: {
    schemaVersion: 1,
    id: "verify-states",
    version: "1.0.0",
    description:
      "Capture the coverage matrix — three device classes x named sections x interaction-reachable " +
      "states — for a local artifact or a remote research source, with every shot labelled and every " +
      "unreachable viewport or section named as a gap.",
    triggers: ["coverage matrix", "multi-viewport proof", "section-by-section review"],
    tools: ["verify_states"],
    contextProviders: [],
    promptFragments: [],
    evidenceAdapters: ["render", "browser-action", "browser-state"],
    integrations: [],
    authority: ["read"],
    scope: "run",
  },
  activate: (context) => {
    registerVerifyStatesTool(context.registry);
    return {};
  },
};

/** The file URL the local branch would load — used by the checks to assert the seam's input. */
export function verifyStatesFileUrl(absPath: string): string {
  return pathToFileURL(absPath).toString();
}

/**
 * Do two viewport tables agree on the three device classes?
 *
 * Exported so this is a MEASURABLE function rather than a condition buried in a check: the check
 * feeds it the table parsed out of `browse-page.ts` and the sizes the REAL capture path reported,
 * and a separate assertion feeds it deliberately wrong tables (a missing entry, a resized entry) and
 * requires it to say NO. Without that second assertion a comparison that always returned "fine"
 * would pass the integration check on the happy path and fail on nothing.
 *
 * MEASURED while building this: the integration half cannot be falsified by rewriting
 * `browse-page.ts` and re-reading it inside one process on this box — the workspace filesystem
 * backend handed back a READ-STALE document (48 087 chars) whose bytes disagreed with the 48 126
 * `statSync` reported for the same path, so the mutation was invisible to the check rather than to
 * the check being wrong. That is why the decision lives in a function with its own assertion.
 */
export function verifyStatesDeviceSizesMatch(
  remote: Record<string, { width: number; height: number }>,
  local: Record<string, { width: number; height: number }>,
  expected: Record<string, { width: number; height: number }>,
): { ok: boolean; missing: string[]; mismatched: string[] } {
  const missing: string[] = [];
  const mismatched: string[] = [];
  for (const [name, size] of Object.entries(expected)) {
    const remoteSize = remote[name];
    if (!remoteSize) {
      missing.push(name);
      continue;
    }
    if (remoteSize.width !== size.width || remoteSize.height !== size.height) {
      mismatched.push(`${name}: remote ${remoteSize.width}×${remoteSize.height}, expected ${size.width}×${size.height}`);
      continue;
    }
    const localSize = local[name];
    if (!localSize || localSize.width !== size.width || localSize.height !== size.height) {
      mismatched.push(
        `${name}: local capture path reports ${localSize ? `${localSize.width}×${localSize.height}` : "nothing"}, expected ${size.width}×${size.height}`,
      );
    }
  }
  // A remote table that has fewer entries than the device classes plus the legacy pair cannot serve
  // every name the tool may ask for, so a short table is a failure even when the three device
  // classes happen to be present.
  const short = Object.keys(remote).length < Object.keys(expected).length + 2;
  return { ok: missing.length === 0 && mismatched.length === 0 && !short, missing: short ? [...missing, `only ${Object.keys(remote).length} entries in the table`] : missing, mismatched };
}

/** Re-exported so a check can assert the vocabulary is the shared contract's, not a new one. */
export { parseActionsDetailed };

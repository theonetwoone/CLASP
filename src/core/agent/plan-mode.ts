// Plan mode — separate thinking from doing (Cursor / Claude Code pattern).
// Read-only explore + structured plan artifact; no implementation until the
// user runs a normal (non-plan) pass against the saved plan.
//
// Accurate prescopic checklist (from top agent frameworks):
// goal + constraints/non-goals → unknowns/clarify → research gaps →
// current state → approach/trade-offs → sequenced work → acceptance/verify → risks.

import * as fs from "fs";
import * as path from "path";

/**
 * Tools that mutate workspace / durable project memory — blocked in plan mode.
 * Research pipeline tools stay ALLOWED (web_search, research_brief, browse_page,
 * fetch_url, research_query, research_source_propose, research_capsule_write,
 * research_source_set_status) so scoping can deep-read and distill techniques.
 * Human approve of lasting research cards (research_capsule_set_status) stays blocked.
 */
export const PLAN_MODE_BLOCKED_TOOLS = new Set([
  "write_file",
  "edit_file",
  "create_dir",
  "delete_file",
  "run_command",
  "run_tests",
  "git_commit",
  "memory_write",
  "memory_propose",
  "memory_update",
  "memory_delete",
  "memory_to_global",
  "memory_scar",
  "memory_promote",
  "skill_save",
  "skill_import",
  "skill_forget",
  "standard_save",
  "standard_amend",
  "standard_delete",
  "ingest",
  "research_capsule_set_status",
  "tool_propose",
]);

export function isPlanModeToolBlocked(name: string): boolean {
  return PLAN_MODE_BLOCKED_TOOLS.has(String(name || ""));
}

export const PLAN_MODE_BLOCK_MESSAGE =
  "PLAN MODE is read-only for implementation — cannot write/edit project files, " +
  "run commands/tests, ingest, or mutate project MEMORY/skills/standards. " +
  "Research is allowed (web_search / research_brief / browse_page / fetch_url / " +
  "research_capsule_write / research_source_*). Explore, research, plan_write, then finish. " +
  "The user will start a normal RUN to build.";

/**
 * Soft detect: complex / multi-file / architectural asks where plan mode helps.
 * Used to nudge via suggest_plan_mode and RUN UI hints — not auto-forced.
 */
export function looksLikePlanWorthyAsk(task: string): boolean {
  const t = String(task ?? "").toLowerCase().trim();
  if (!t || t.length < 24) return false;
  if (/\b(just|quickly|only)\s+(fix|rename|typo|color)\b/.test(t)) return false;
  return (
    /\b(plan|architect|design|scope|prescope|roadmap|breakdown|decompose)\b/.test(t) ||
    /\b(multi-?file|across\s+(the\s+)?(codebase|project)|refactor\s+the|migrate|overhaul)\b/.test(
      t,
    ) ||
    /\b(feature|system|pipeline|integration)\b[\s\S]{0,80}\b(build|add|implement|create)\b/.test(
      t,
    ) ||
    /\b(build|implement|create|add)\b[\s\S]{0,80}\b(feature|system|dashboard|auth|api|app)\b/.test(
      t,
    ) ||
    (/\band\b/.test(t) && /\b(then|also|plus|as well)\b/.test(t) && t.length > 80)
  );
}

/** System block served when plan mode is active. */
export function renderPlanModeBlock(): string {
  return [
    "## PLAN MODE (read-only — no implementation)",
    "Produce a proportional, evidence-aware plan for the user's actual outcome.",
    "A tiny task may need one step. Add steps only for real dependencies, risk, or independent deliverables.",
    "",
    "### Required content",
    "- **Goal** — the concrete outcome and important user constraints.",
    "- **Work** — one or more ordered, independently meaningful actions.",
    "- **Acceptance** — evidence that would prove the requested outcome.",
    "Include current state, unknowns, research, trade-offs, or risks only when they change the work.",
    "Do not invent a research phase, UI phase, architecture migration, or minimum scope.",
    "",
    "Use read/search/research tools only when they reduce a material unknown.",
    "Call **plan_write** once the plan is actionable, then **finish**.",
    "- **finish** only after plan_write — summary = plan ready for BUILD.",
    "Do NOT write code, edit files, ingest, or save skills/standards in this mode.",
  ].join("\n");
}

export const PLAN_RESEARCH_REQUIRED_MESSAGE =
  "plan_write blocked: this task explicitly requires current external evidence first " +
  "(web_search / research_brief / browse_page / fetch_url with ok=true). " +
  "Ordinary plans and UI plans have no compulsory research phase. A CAPTCHA or empty search does not satisfy " +
  "plan_write — retry Chromium search or research_brief/fetch_url with a known URL.";

/**
 * Only explicit research/current-fact asks require external evidence before
 * plan_write. UI shape, task size, and an eager preference never create a phase.
 */
export function planModeRequiresExternalResearch(opts: {
  task: string;
  researchStance?: "auto" | "eager" | "deep" | "off";
  openUiAsk?: boolean;
  cloneFromReference?: boolean;
  attachmentComposeAsk?: boolean;
}): boolean {
  if (opts.researchStance === "off") return false;
  // Attachments / reference shots are ground truth — do not force gallery web_search.
  if (opts.cloneFromReference || opts.attachmentComposeAsk) return false;
  const t = String(opts.task || "").toLowerCase();
  if (/\b(research|look\s*up|find\s+out|investigate)\b/.test(t)) return true;
  // A named live URL or explicitly current external fact requires grounding.
  if (/https?:\/\/|\b(latest|current price|today(?:'s)?|breaking|as of now)\b/i.test(t)) return true;
  return false;
}

export const PLAN_FINISH_REQUIRED_MESSAGE =
  "finish not accepted yet: PLAN MODE requires plan_write this run before finish. " +
  "Resolve material unknowns, save a proportional plan, then finish.";

/** Keep the required plan in sync with renderPlanModeBlock and plan_write. */
export const PLAN_REQUIRED_SECTION_KEYS = ["goal", "work", "acceptance"] as const;
const PLAN_SECTION_KEYS = [
  "goal",
  "constraint",
  "unknown",
  "research",
  "current",
  "approach",
  "work",
  "acceptance",
  "risk",
] as const;

export type PlanSectionKey = (typeof PLAN_SECTION_KEYS)[number];

export interface PlanQualityResult {
  ok: boolean;
  message?: string;
  missingSections?: string[];
  stats?: {
    chars: number;
    steps: number;
    sectionsFound: string[];
  };
}

const SECTION_ALIASES: Record<PlanSectionKey, RegExp> = {
  goal: /\bgoals?\b|\bobjectives?\b|\boutcomes?\b|\baims?\b/i,
  constraint: /\bconstraints?\b|\bnon-?goals?\b|\blimitations?\b|\bboundar/i,
  unknown: /\bunknowns?\b|\bopen questions?\b|\bopen issues?\b|\bclarif|\bassumptions?\b/i,
  research: /\bresearch\b|\bevidence\b|\bfindings?\b|\binvestigation\b|\bsources?\b/i,
  current: /\bcurrent state\b|\bexisting\b|\bas-?is\b|\bworkspace\b|\bstatus quo\b|\bbaseline\b/i,
  approach: /\bapproach\b|\btrade-?offs?\b|\bstrategy\b|\barchitecture\b|\bdesign\b|\bsolution\b/i,
  work: /^work\b|\bwork breakdown\b|\bbreakdown\b|\bsteps?\b|\btasks?\b|\broadmap\b|\bimplementation\b|\bexecution\b|\brollout\b/i,
  acceptance: /\bacceptance\b|\bverify\b|\bverification\b|\bdone when\b|\bvalidation\b|\bsuccess criteria\b|\bdefinition of done\b|\btest plan\b/i,
  risk: /\brisks?\b|\bfailure modes?\b|\bmitigations?\b|\bconcerns?\b|\bpitfalls?\b/i,
};

/**
 * Normalize a plan heading for alias matching: the deadlock log showed
 * semantically present sections missed because headings were numbered or
 * bulleted ("1. Architecture", "- Verification"). Strip the decoration so
 * aliases match the semantic title.
 */
export function normalizePlanHeading(heading: string): string {
  return String(heading || "")
    .replace(/^[\s>*_`#]+/, "")
    .replace(/^\d+[\.\)]\s+/, "")
    .replace(/^[-*•–—]\s+/, "")
    .replace(/^\d+[\.\)]\s+/, "")
    .trim();
}

/** Split markdown into ## / ### headed sections. */
export function parsePlanSections(
  markdown: string,
): Array<{ heading: string; body: string }> {
  const text = String(markdown || "").replace(/\r\n/g, "\n");
  const re = /^(#{1,3})\s+(.+)$/gm;
  const hits: Array<{ title: string; index: number; len: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    hits.push({ title: m[2].trim(), index: m.index, len: m[0].length });
  }
  const out: Array<{ heading: string; body: string }> = [];
  for (let i = 0; i < hits.length; i++) {
    const start = hits[i].index + hits[i].len;
    const end = i + 1 < hits.length ? hits[i + 1].index : text.length;
    out.push({
      heading: hits[i].title,
      body: text.slice(start, end).trim(),
    });
  }
  return out;
}

function countWorkSteps(body: string): number {
  const lines = body.split("\n");
  let n = 0;
  for (const line of lines) {
    if (/^\s*(?:\d+[\.\)]\s+|[-*+]\s+\*?\*?\[|\s*[-*+]\s+)/.test(line)) n += 1;
  }
  return n;
}

function isHollowBody(body: string, key: PlanSectionKey): boolean {
  const b = body.replace(/\s+/g, " ").trim();
  if (!b) return true;
  if (/^(?:[-*]\s*)?(none\.?|n\/a\.?|tbd\.?|todo\.?|-)$/i.test(b)) return true;
  return false;
}

/**
 * True when the plan tells BUILD to paste/embed the screenshot as the hero
 * (lazy photo-card / TextureLoader cheat) — not when it recreates the form.
 *
 * Mentions of clasp-attach as REFERENCE + Three.js/WebGL recreation must pass.
 */
export function planSuggestsScreenshotAsHero(markdown: string): boolean {
  const t = String(markdown || "");
  if (!/clasp-attach|screenshot|attached image|reference (image|shot|png|jpg)/i.test(t)) {
    return false;
  }

  // Negated "never/don't embed the screenshot" is anti-cheat, not a cheat.
  const withoutNegatedEmbed = t.replace(
    /\b(never|do\s+not|don't|dont|not)\s+(embed|paste|drop)\b[\s\S]{0,80}\b(clasp-attach|screenshot|attached)/gi,
    " ",
  );

  // Hard cheats — bitmap as the centerpiece.
  if (
    /\b(embed|paste|drop)\b[\s\S]{0,70}\b(clasp-attach-\d+|the screenshot|attached (image|shot|png|jpg)|screenshot)\b/i.test(
      withoutNegatedEmbed,
    )
  ) {
    return true;
  }
  if (
    (/\b(img\s*src|background-image|textureloader|new\s+image\s*\()\b[\s\S]{0,100}\bclasp-attach/i.test(
      t,
    ) ||
      /\bclasp-attach-\d+\S{0,24}[^\n]{0,100}\b(textureloader|img\s*src|background-image)\b/i.test(
        t,
      )) &&
    /\b(hero|sculpture|centerpiece|central|focal|3d object)\b/i.test(t)
  ) {
    return true;
  }
  if (
    /\bclasp-attach-\d+\S{0,24}[^\n]{0,100}\bas\s+(the\s+|a\s+)?(central\s+|hero\s+|main\s+|interactive\s+)?((?:3d\s+)?sculpture|photo.?card|centerpiece|3d object|hero image)\b/i.test(
      t,
    )
  ) {
    return true;
  }
  if (
    /\b(prominently\s+feature|use|display|feature|place|put)\b[\s\S]{0,70}\bclasp-attach-\d+\S{0,24}[^\n]{0,100}\bas\s+(the\s+|a\s+)?(central\s+|hero\s+|main\s+)?((?:3d\s+)?sculpture|photo.?card|centerpiece|3d object)\b/i.test(
      t,
    )
  ) {
    return true;
  }
  if (
    /\b(photo|screenshot|attach)\b[\s\S]{0,40}\b(in a|as a)\b[\s\S]{0,40}\b(card|container|frame)\b[\s\S]{0,40}\b(tilt|hover|sculpture)\b/i.test(
      t,
    )
  ) {
    return true;
  }

  return false;
}

/** Clone/compose plans must name a recreate stack — not mood-board prose alone. */
export function planHasRecreationStrategy(markdown: string): boolean {
  const t = String(markdown || "");
  return (
    /\b(three\.?js|webgl|webgpu|canvas|svg\s+paths?|procedural|recreate|reconstruct|rebuild)\b/i.test(
      t,
    ) &&
    /\b(mesh|geometry|shader|material|scene|renderer|draw|path|extrude|icosahedron|boxgeometry|sculpture|centerpiece)\b/i.test(
      t,
    )
  );
}

/**
 * True when the plan forces a zero-config single-file HTML monolith as the
 * architecture without the user asking for that — common lazy default.
 */
export function planForcesLazySingleFile(markdown: string, task?: string): boolean {
  const ask = String(task || "").toLowerCase();
  if (
    /\bsingle[- ]?file\b/.test(ask) ||
    /\bone\s+(html|file)\b/.test(ask) ||
    /\bonly\s+index\.html\b/.test(ask) ||
    /\bstandalone\s+html\b/.test(ask) ||
    /\ball\s+in\s+one\s+(html|file)\b/.test(ask) ||
    /\bzero[- ]?config\b/.test(ask)
  ) {
    return false;
  }
  const t = String(markdown || "");
  const forces =
    /\bsingle[- ]?file\b/i.test(t) ||
    /\bstandalone,?\s+zero[- ]?config\b/i.test(t) ||
    /\bzero[- ]?config\b[^\n.]{0,80}\bindex\.html\b/i.test(t) ||
    /\bunified[^\n.]{0,40}single[- ]?file\b/i.test(t) ||
    (/\bonly\s+(an?\s+)?index\.html\b/i.test(t) &&
      /\bembedded\s+(css|js|javascript)\b|\binline\s+(css|js)\b|\ball\s+in\s+one\b/i.test(t));
  if (!forces) return false;
  // Honest trade-off that keeps multi-file open is fine.
  if (
    /\bmulti[- ]?file\b/i.test(t) &&
    /\b(prefer|preferred|choose|chosen|unless|if the user|when asked)\b/i.test(t)
  ) {
    return false;
  }
  return true;
}

function planSectionBodies(md: string): Map<PlanSectionKey, string> {
  const byKey = new Map<PlanSectionKey, string>();
  for (const sec of parsePlanSections(md)) {
    const heading = normalizePlanHeading(sec.heading);
    for (const key of PLAN_SECTION_KEYS) {
      if (!SECTION_ALIASES[key].test(heading)) continue;
      const prior = byKey.get(key);
      // A title containing a section word must not hide a later actual section.
      if (prior === undefined || isHollowBody(prior, key) ||
          (key === "work" && countWorkSteps(prior) === 0 && countWorkSteps(sec.body) > 0)) {
        byKey.set(key, sec.body);
      }
    }
  }
  return byKey;
}

/**
 * Hard quality gate for plan_write — rejects sketches that BUILD cannot execute.
 */
export function assessPlanMarkdownQuality(
  markdown: string,
  opts?: { cloneAsk?: boolean; openUiAsk?: boolean; task?: string },
): PlanQualityResult {
  const md = String(markdown || "").trim();
  if (!md) {
    return {
      ok: false,
      message: "plan is empty",
      stats: { chars: md.length, steps: 0, sectionsFound: [] },
    };
  }

  const byKey = planSectionBodies(md);
  const foundKeys = [...byKey.keys()];
  const requiredKeys: PlanSectionKey[] = [...PLAN_REQUIRED_SECTION_KEYS];
  const missing = requiredKeys.filter((k) => !byKey.has(k));
  if (missing.length) {
    return {
      ok: false,
      message:
        "plan missing required sections: " +
        missing.join(", ") +
        ". Use Goal, Work and Acceptance headings. Add other sections only if they affect the work.",
      missingSections: [...missing],
      stats: { chars: md.length, steps: 0, sectionsFound: foundKeys },
    };
  }

  const hollow: string[] = [];
  for (const key of PLAN_SECTION_KEYS) {
    const body = byKey.get(key);
    if (body == null) continue;
    if (isHollowBody(body, key)) hollow.push(key);
  }
  if (hollow.length) {
    return {
      ok: false,
      message:
        "plan sections too hollow (need concrete detail): " +
        hollow.join(", ") +
        ". Supply concrete details or remove optional sections that do not apply.",
      stats: { chars: md.length, steps: 0, sectionsFound: foundKeys },
    };
  }

  const workBody = byKey.get("work") || "";
  const steps = countWorkSteps(workBody);
  if (steps < 1) {
    return {
      ok: false,
      message:
        "Work needs at least one concrete action. Use more only when dependencies or risk require them.",
      stats: { chars: md.length, steps, sectionsFound: foundKeys },
    };
  }

  return {
    ok: true,
    stats: { chars: md.length, steps, sectionsFound: foundKeys },
  };
}

// ---------------------------------------------------------------------------
// Plan validator deadlock breaker (1.2). Run msjf91bt: a materially complete
// structured plan was rejected 19 iterations in a row on alias/hollow/keyword
// heuristics — the model could not see what the gate wanted. The breaker
// downgrades those soft rejections to warnings once the plan is demonstrably
// complete, while unreadably thin or mechanically corrupt plans stay hard.
// ---------------------------------------------------------------------------

/** Recognized required and optional sections, using the same aliases as the validator. */
export function planSectionKeysFound(markdown: string): string[] {
  return [...planSectionBodies(String(markdown || "")).keys()];
}

/** Quick rejection check. Material completeness still requires work steps. */
export function planWorkStepCount(markdown: string): number {
  return countWorkSteps(String(markdown || "").replace(/\r\n/g, "\n"));
}

/**
 * Materially complete: the plan clearly maps the work even when a strict
 * section/keyword check still fails. One meaningful step is sufficient.
 */
export function planMateriallyComplete(
  markdown: string,
  opts?: { cloneAsk?: boolean; openUiAsk?: boolean },
): boolean {
  const md = String(markdown || "").trim();
  if (!md) return false;
  const byKey = planSectionBodies(md);
  // A retry can relax a hollow optional section, never missing required content.
  return PLAN_REQUIRED_SECTION_KEYS.every(key => !isHollowBody(byKey.get(key) || "", key)) &&
    countWorkSteps(byKey.get("work") || "") > 0;
}

/**
 * Cheap char-diff: fraction of positions that differ between two plans
 * (length-normalized). Used by the identical-rejection circuit breaker —
 * "same rejection, plan changed <10%" means the model cannot fix what it
 * cannot see, so accept-with-warnings instead of deadlocking.
 */
export function planChangeRatio(prev: string, next: string): number {
  const a = String(prev || "").replace(/\s+/g, " ").trim();
  const b = String(next || "").replace(/\s+/g, " ").trim();
  const max = Math.max(a.length, b.length);
  if (!max) return 0;
  let diff = Math.abs(a.length - b.length);
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) diff += 1;
  return diff / max;
}

export interface PlanRejectionState {
  /** Run this tracker belongs to (reset on run change). */
  runId: string;
  /** Consecutive plan_write rejections in this run. */
  rejections: number;
  /** Last rejection message (circuit-breaker identity). */
  lastMessage: string;
  /** Last rejected plan (normalized) for the change-ratio check. */
  lastPlan: string;
}

export function newPlanRejectionState(runId: string): PlanRejectionState {
  return { runId, rejections: 0, lastMessage: "", lastPlan: "" };
}

export interface PlanBreakerDecision {
  /** True when the rejection should be downgraded to accept-with-warnings. */
  acceptWithWarnings: boolean;
  /** Warning text to embed in the accepted plan + tool output. */
  warnings?: string;
}

/**
 * Decide whether a plan_write rejection deadlocks the run and should be
 * downgraded to accept-with-warnings. Only unreadably thin plans remain hard.
 *
 * Breakers:
 * - 3rd consecutive rejection of a materially complete plan → accept.
 * - Identical rejection message twice with plan changed <10% → accept now.
 */
export function planRejectionBreaker(
  state: PlanRejectionState,
  markdown: string,
  quality: PlanQualityResult,
  opts?: { cloneAsk?: boolean; openUiAsk?: boolean },
): PlanBreakerDecision {
  const md = String(markdown || "").trim();
  const message = String(quality.message || "plan quality gate failed");

  // Mechanical rejections stay hard — the breaker exists for soft heuristics.
  const hardThin = !md || planWorkStepCount(md) < 1;

  const sameMessage = state.rejections > 0 && state.lastMessage === message;
  const changeRatio = state.lastPlan ? planChangeRatio(state.lastPlan, md) : 1;
  const identicalRepeat = sameMessage && changeRatio < 0.1;

  state.rejections += 1;
  state.lastMessage = message;
  state.lastPlan = md.replace(/\s+/g, " ").trim();

  if (hardThin) return { acceptWithWarnings: false };

  const complete = planMateriallyComplete(md, opts);
  if (identicalRepeat && complete) {
    return {
      acceptWithWarnings: true,
      warnings:
        "identical rejection repeated with a <10% plan change — the validator " +
        "deadlocked on soft heuristics. Original rejection: " + message,
    };
  }
  if (state.rejections >= 3 && complete) {
    return {
      acceptWithWarnings: true,
      warnings:
        `plan_write rejected a materially complete plan ${state.rejections} times — ` +
        "remaining failures downgraded to warnings. Original rejection: " + message,
    };
  }
  return { acceptWithWarnings: false };
}

export function plansDir(root: string): string {
  return path.join(root, ".clasp", "plans");
}

export function newPlanId(): string {
  return `plan_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export interface SavedPlan {
  id: string;
  path: string;
  title: string;
  markdown: string;
}

/** Persist a plan markdown under .clasp/plans/. */
export function savePlanFile(
  root: string,
  markdown: string,
  opts?: { id?: string; title?: string },
): SavedPlan {
  const id = opts?.id || newPlanId();
  const title =
    String(opts?.title || "").trim() ||
    (/^#\s+(.+)$/m.exec(markdown)?.[1]?.trim() || "Untitled plan");
  const dir = plansDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.md`);
  const body = markdown.trim().startsWith("#")
    ? markdown.trim()
    : `# ${title}\n\n${markdown.trim()}`;
  const stamped =
    body +
    `\n\n---\n_CLASP plan ${id} · ${new Date().toISOString()}_\n`;
  fs.writeFileSync(file, stamped, "utf8");
  return { id, path: file, title, markdown: stamped };
}

export function listPlanFiles(root: string): Array<{ id: string; path: string; title: string; mtime: number }> {
  const dir = plansDir(root);
  if (!fs.existsSync(dir)) return [];
  const out: Array<{ id: string; path: string; title: string; mtime: number }> = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".md")) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.statSync(file);
      const raw = fs.readFileSync(file, "utf8");
      const title = /^#\s+(.+)$/m.exec(raw)?.[1]?.trim() || name.replace(/\.md$/, "");
      out.push({
        id: name.replace(/\.md$/, ""),
        path: file,
        title,
        mtime: st.mtimeMs,
      });
    } catch {
      /* skip */
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

export function loadPlanFile(root: string, idOrPath: string): { ok: boolean; markdown?: string; path?: string; error?: string } {
  const raw = String(idOrPath || "").trim();
  if (!raw) return { ok: false, error: "plan id or path required" };
  let file = raw;
  if (!path.isAbsolute(raw) && !raw.includes("/") && !raw.includes("\\")) {
    file = path.join(plansDir(root), raw.endsWith(".md") ? raw : `${raw}.md`);
  } else if (!path.isAbsolute(raw)) {
    file = path.resolve(root, raw);
  }
  try {
    if (!fs.existsSync(file)) return { ok: false, error: `plan not found: ${raw}` };
    return { ok: true, markdown: fs.readFileSync(file, "utf8"), path: file };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Soft nudge text when ask looks plan-worthy but plan mode is off. */
export function planModeSuggestNudge(): string {
  return (
    "## PLAN MODE SUGGESTED\n" +
    "This ask looks multi-step / architectural. Prefer RUN → PLAN MODE (read-only " +
    "explore + plan_write) with an optional stronger plan provider/model in SETUP, " +
    "then BUILD with a normal run. Or call suggest_plan_mode to surface the toggle."
  );
}

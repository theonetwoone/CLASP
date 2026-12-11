// Standards — the SHOWN quality baseline. Markdown describing what "good"
// means here: hand-written in the STANDARDS editor, or distilled by the agent
// from a SETUP baseline/benchmark folder via baseline_* + standard_save.
// Compiler serves it verbatim as ## STANDARD; finish needs point-by-point
// assessment. Files: .clasp/standard.md (default) and/or
// .clasp/standards/<name>.md. Global copies live under ~/.clasp/ so a fresh
// project folder still has a bar until re-distilled. Empty when none — never fabricated.

import * as fs from "fs";
import * as path from "path";
import { claspHome } from "../paths";

export interface Standard {
  name: string;
  content: string;
  /** project = this folder; global = ~/.clasp (persists across projects). */
  scope?: "project" | "global";
}

/** Total cap across all served standards (~12k tokens at ~4 chars/token).
 *  Multi-domain distilled bars need room; head+tail elision still applies if over. */
const STANDARD_TOKEN_CAP = 12_000;
const CHARS_PER_TOKEN = 4;
/** Never elide a file below this size, even when many standards exist. */
const MIN_FILE_CHARS = 2400;

/** The header the compiler puts above the served standard. */
export const STANDARD_HEADER =
  "This is the user's portable QUALITY + COMPLEXITY contract — calibrated from their " +
  "baseline analysis across domains present (craft, systems/methods, imagery, documents, scale). " +
  "A fresh instance must be able to use it from this text alone (without reopening the corpus). " +
  "It is the floor: meet every applicable section, then exceed it where the ask allows; finishing at the bar is the minimum acceptable, not the goal. " +
  "Before finish, assess point by point against the sections that apply to the ask.";

function standardsDir(root: string): string {
  return path.join(root, ".clasp", "standards");
}

function globalStandardsDir(): string {
  return path.join(claspHome(), "standards");
}

/** Filesystem-safe standard name ("My Bar!" → "my-bar"). */
export function safeStandardName(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "standard";
}

function standardPath(root: string, name: string): string {
  const safe = safeStandardName(name);
  return safe === "standard"
    ? path.join(root, ".clasp", "standard.md")
    : path.join(standardsDir(root), `${safe}.md`);
}

function globalStandardPath(name: string): string {
  const safe = safeStandardName(name);
  return safe === "standard"
    ? path.join(claspHome(), "standard.md")
    : path.join(globalStandardsDir(), `${safe}.md`);
}

/** Head+tail elision: keep both ends, mark the dropped middle. */
function elide(content: string, capChars: number): string {
  if (content.length <= capChars) return content;
  const head = Math.floor(capChars * 0.65);
  const tail = Math.floor(capChars * 0.25);
  const dropped = content.length - head - tail;
  return `${content.slice(0, head)}\n[... elided ${dropped} chars ...]\n${content.slice(content.length - tail)}`;
}

function collectStandardFiles(
  root: string,
  scope: "project" | "global",
): Array<{ name: string; file: string; scope: "project" | "global" }> {
  const files: Array<{ name: string; file: string; scope: "project" | "global" }> = [];
  const defaultFile =
    scope === "global"
      ? path.join(claspHome(), "standard.md")
      : path.join(root, ".clasp", "standard.md");
  if (fs.existsSync(defaultFile)) {
    files.push({ name: "standard", file: defaultFile, scope });
  }
  const dir = scope === "global" ? globalStandardsDir() : standardsDir(root);
  try {
    const named = fs
      .readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith(".md"))
      .sort();
    for (const f of named) {
      files.push({
        name: path.basename(f, path.extname(f)),
        file: path.join(dir, f),
        scope,
      });
    }
  } catch {
    // No standards dir — fine.
  }
  return files;
}

/**
 * Editor/list surface: raw (non-elided) standards from project + global.
 * Project same-name overrides global for content; scope reflects the winning file.
 */
export function listStandardsRaw(root: string): Standard[] {
  const globalFiles = collectStandardFiles(root, "global");
  const projectFiles = collectStandardFiles(root, "project");
  const byName = new Map<string, { name: string; file: string; scope: "project" | "global" }>();
  for (const f of globalFiles) byName.set(f.name, f);
  for (const f of projectFiles) byName.set(f.name, f);
  const out: Standard[] = [];
  for (const f of [...byName.values()].sort((a, b) => {
    if (a.name === "standard") return -1;
    if (b.name === "standard") return 1;
    return a.name.localeCompare(b.name);
  })) {
    try {
      const content = fs.readFileSync(f.file, "utf8");
      if (!content.trim()) continue;
      out.push({ name: f.name, content, scope: f.scope });
    } catch {
      /* skip unreadable */
    }
  }
  return out;
}

/**
 * Load project standards, falling back to / merging with ~/.clasp global bars.
 * Project file of the same name wins (overrides global). Global-only names still served
 * so a fresh folder keeps the promoted checklist.
 */
export function loadStandards(root: string, opts?: { includeGlobal?: boolean }): Standard[] {
  const globalFiles = opts?.includeGlobal === true ? collectStandardFiles(root, "global") : [];
  const projectFiles = collectStandardFiles(root, "project");
  const byName = new Map<string, { name: string; file: string; scope: "project" | "global" }>();
  for (const f of globalFiles) byName.set(f.name, f);
  for (const f of projectFiles) byName.set(f.name, f); // project overrides
  const files = [...byName.values()].sort((a, b) => {
    if (a.name === "standard") return -1;
    if (b.name === "standard") return 1;
    return a.name.localeCompare(b.name);
  });
  if (!files.length) return [];

  const budgetChars = STANDARD_TOKEN_CAP * CHARS_PER_TOKEN;
  const perFile = Math.max(MIN_FILE_CHARS, Math.floor(budgetChars / files.length));
  const out: Standard[] = [];
  let used = 0;
  for (const f of files) {
    if (used >= budgetChars) break;
    let content: string;
    try {
      content = fs.readFileSync(f.file, "utf8").trim();
    } catch {
      continue;
    }
    if (!content) continue;
    content = elide(content, Math.min(perFile, budgetChars - used));
    used += content.length;
    out.push({ name: f.name, content, scope: f.scope });
  }
  return out;
}

/** Raw project-only standard (no elision) — for merge/replace prompts. */
export function readProjectStandardRaw(root: string, name = "standard"): string {
  try {
    const file = standardPath(root, name);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
  } catch {
    return "";
  }
}

/** Raw global standard (no elision). */
export function readGlobalStandardRaw(name = "standard"): string {
  try {
    const file = globalStandardPath(name);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
  } catch {
    return "";
  }
}

/** True when project or global has a usable checklist. */
export function hasAnyStandard(root: string, name = "standard"): boolean {
  return !!(readProjectStandardRaw(root, name) || readGlobalStandardRaw(name));
}

/** Best prior body for merge: prefer project, else global. */
export function readPriorStandardForMerge(root: string, name = "standard"): string {
  return readProjectStandardRaw(root, name) || readGlobalStandardRaw(name);
}

/** Create or overwrite a project standard. Returns the file written. */
export function saveStandard(root: string, name: string, content: string): string {
  const file = standardPath(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

/** Save/overwrite a global (~/.clasp) standard — persists across projects. */
export function saveGlobalStandard(name: string, content: string): string {
  const file = globalStandardPath(name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

/**
 * Promote a project standard into ~/.clasp so the next folder still has the bar.
 * Copies current project content (or falls back to name's raw file).
 */
export function promoteStandardToGlobal(root: string, name = "standard"): {
  ok: boolean;
  file?: string;
  error?: string;
  chars?: number;
} {
  const safe = safeStandardName(name);
  const body = readProjectStandardRaw(root, safe);
  if (!body.trim()) {
    return { ok: false, error: `no project standard "${safe}" to promote` };
  }
  const file = saveGlobalStandard(safe, body);
  return { ok: true, file, chars: body.length };
}

/** Merge prior + new distill into one checklist body (deterministic, no LLM). */
export function mergeStandardBodies(prior: string, next: string, label?: string): string {
  const a = String(prior || "").trim();
  const b = String(next || "").trim();
  if (!a) return b;
  if (!b) return a;
  if (a === b) return b;
  const stamp = label || new Date().toISOString().slice(0, 10);
  return [
    `# Quality checklist (merged ${stamp})`,
    "",
    "### Latest distill (new / updated axes)",
    b,
    "",
    "### Prior bar (retained — review & prune)",
    a,
    "",
  ].join("\n");
}

/** Section heading for critique-earned lessons inside a standard file. */
export const LIVED_LESSONS_HEADING = "### Lived lessons";

/** Max lived-lesson bullets kept on disk (oldest dropped). */
const MAX_LIVED_LESSONS = 24;

function readStandardRaw(root: string, name: string): string {
  const file = standardPath(root, name);
  try {
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  } catch {
    return "";
  }
}

/**
 * Append one lived-lesson bullet under ### Lived lessons (create section/file
 * if missing). Trims to the newest MAX_LIVED_LESSONS bullets. Returns path.
 */
export function amendStandard(
  root: string,
  name: string,
  lesson: string,
  because: string,
): string {
  const safe = safeStandardName(name || "standard");
  const file = standardPath(root, safe);
  const bullet = `- ${lesson.trim().replace(/^\s*-\s*/, "")}`;
  const note = `_Because: ${because.trim()}_`;
  const entry = `${bullet}\n  ${note}`;

  let body = readStandardRaw(root, safe).trimEnd();
  if (!body) {
    body = `# ${safe}\n\n${LIVED_LESSONS_HEADING}\n\n${entry}\n`;
    return saveStandard(root, safe, body);
  }

  const headingIdx = body.indexOf(LIVED_LESSONS_HEADING);
  if (headingIdx < 0) {
    body = `${body}\n\n${LIVED_LESSONS_HEADING}\n\n${entry}\n`;
    return saveStandard(root, safe, body);
  }

  const before = body.slice(0, headingIdx + LIVED_LESSONS_HEADING.length);
  let after = body.slice(headingIdx + LIVED_LESSONS_HEADING.length);
  // Drop trailing content that looks like another ### section after lessons.
  const nextH3 = after.search(/\n### /);
  let tail = "";
  if (nextH3 >= 0) {
    tail = after.slice(nextH3);
    after = after.slice(0, nextH3);
  }

  const existing = after
    .split(/\n(?=- )/)
    .map((s) => s.trim())
    .filter((s) => s.startsWith("- "));
  existing.push(entry);
  const kept = existing.slice(-MAX_LIVED_LESSONS);
  body = `${before}\n\n${kept.join("\n\n")}${tail ? `\n${tail.trimStart()}` : ""}\n`;
  return saveStandard(root, safe, body);
}

/** Remove a project standard. Returns true when something was deleted. */
export function deleteStandard(root: string, name: string): boolean {
  const file = standardPath(root, name);
  if (!fs.existsSync(file)) return false;
  fs.rmSync(file);
  return true;
}

/** Remove a global (~/.clasp) standard. */
export function deleteGlobalStandard(name: string): boolean {
  const file = globalStandardPath(name);
  if (!fs.existsSync(file)) return false;
  fs.rmSync(file);
  return true;
}

/** Render the ## STANDARD block body (header + named sections). */
export function renderStandardBlock(standards: Standard[]): string {
  if (!standards.length) return "";
  const sections = standards.map((s) => {
    const scope = s.scope === "global" ? " (global)" : "";
    return `### ${s.name}${scope}\n${s.content}`;
  });
  return `## STANDARD\n${STANDARD_HEADER}\n\n${sections.join("\n\n")}`;
}

/** Signals used only at serve time to pick applicable ### sections. */
export interface StandardSliceSignals {
  task?: string;
  workspaceDelivery?: "required" | "not_needed" | "unknown";
  /** Rough stack hints from task/paths — not product names. */
  hints?: {
    htmlCss?: boolean;
    typescript?: boolean;
    apiDb?: boolean;
    auth?: boolean;
    documents?: boolean;
    visual?: boolean;
  };
  /** Soft token ceiling for served STANDARD body (default ~700). */
  tokenCap?: number;
}

const ALWAYS_KEEP_SECTION =
  /cross-cutting|anti-pattern|lived lessons|domains\s*&\s*scale|domains and scale/i;

function parseH3Sections(body: string): Array<{ title: string; body: string }> {
  const text = String(body || "").replace(/\r\n/g, "\n");
  if (!text.trim()) return [];
  const parts = text.split(/\n(?=###\s+)/);
  const out: Array<{ title: string; body: string }> = [];
  for (const part of parts) {
    const m = part.match(/^###\s+([^\n]+)\n?([\s\S]*)$/);
    if (m) {
      out.push({ title: m[1]!.trim(), body: (m[2] || "").trim() });
    } else if (!out.length && part.trim()) {
      // Preamble before first ### — keep as untitled floor if short.
      out.push({ title: "Preamble", body: part.trim() });
    }
  }
  return out;
}

function inferStandardHints(
  task: string,
): NonNullable<StandardSliceSignals["hints"]> {
  const t = task.toLowerCase();
  return {
    htmlCss:
      /\b(html|css|scss|webgl|canvas|svg|dom|frontend|landing|page|ui|ux|layout|responsive|animation|glass|shader)\b/.test(
        t,
      ) || /\.(html|css|scss|tsx?|jsx?)\b/.test(t),
    typescript: /\b(typescript|tsx|\.ts\b|react|vue|svelte|node|npm|package\.json)\b/.test(t),
    apiDb:
      /\b(api|rest|graphql|supabase|postgres|sql|database|schema|endpoint|backend|server)\b/.test(t),
    auth: /\b(auth|oauth|jwt|login|signup|session|rls)\b/.test(t),
    documents: /\b(pdf|document|markdown|docs?|research paper|report)\b/.test(t),
    visual:
      /\b(visual|design|imagery|composition|typography|motion|animation|webgl|canvas|shader|css)\b/.test(
        t,
      ),
  };
}

function sectionMatchesHints(
  title: string,
  hints: NonNullable<StandardSliceSignals["hints"]>,
): boolean {
  const t = title.toLowerCase();
  if (ALWAYS_KEEP_SECTION.test(t) || t === "preamble") return true;
  if (/style famil|imagery|composition|visual|typography|motion|frontend|ui|web/i.test(t)) {
    return !!(hints.htmlCss || hints.visual);
  }
  if (/systems?|methods?|architecture|typescript|module|monorepo|api|schema|batch/i.test(t)) {
    return !!(hints.typescript || hints.apiDb || hints.auth);
  }
  if (/document|research|writing|editorial/i.test(t)) return !!hints.documents;
  if (/auth|security|env|secret/i.test(t)) return !!hints.auth || !!hints.apiDb;
  // Unknown section: keep only if delivery looks broad (unknown delivery).
  return false;
}

/**
 * Serve-time slice of a standard body. Full on-disk bar is unchanged.
 * Always keeps cross-cutting / anti-patterns / lived lessons / domains.
 */
export function selectStandardSections(
  content: string,
  signals?: StandardSliceSignals,
): string {
  const sections = parseH3Sections(content);
  if (!sections.length) return content.trim();
  const hints = signals?.hints || inferStandardHints(signals?.task || "");
  const delivery = signals?.workspaceDelivery;
  // Analysis-only: keep floor sections only.
  const analysisOnly = delivery === "not_needed";
  const picked = sections.filter((s) => {
    if (ALWAYS_KEEP_SECTION.test(s.title) || s.title === "Preamble") return true;
    if (analysisOnly) return false;
    return sectionMatchesHints(s.title, hints);
  });
  // If filter emptied everything but floors, keep floors; if still empty, keep all short.
  const use = picked.length ? picked : sections.filter((s) => ALWAYS_KEEP_SECTION.test(s.title));
  const finalSecs = use.length ? use : sections.slice(0, 3);
  let body = finalSecs
    .map((s) => (s.title === "Preamble" ? s.body : `### ${s.title}\n${s.body}`))
    .join("\n\n");
  const capTokens = Math.max(300, Math.min(1200, signals?.tokenCap ?? 700));
  const capChars = capTokens * CHARS_PER_TOKEN;
  if (body.length > capChars) body = elide(body, capChars);
  return body.trim();
}

/** Render STANDARD with task-sliced section bodies (disk stays full). */
export function renderStandardBlockSliced(
  standards: Standard[],
  signals?: StandardSliceSignals,
): string {
  if (!standards.length) return "";
  const taskHints = {
    ...inferStandardHints(signals?.task || ""),
    ...(signals?.hints || {}),
  };
  const sections = standards.map((s) => {
    const scope = s.scope === "global" ? " (global)" : "";
    const sliced = selectStandardSections(s.content, {
      ...signals,
      hints: taskHints,
    });
    return `### ${s.name}${scope}\n${sliced}`;
  });
  return `## STANDARD\n${STANDARD_HEADER}\n\n${sections.join("\n\n")}`;
}

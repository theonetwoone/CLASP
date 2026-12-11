// Import conventional Agent Skills / CLASP skills into .clasp/skills/
// and optionally mirror as a pending capsule (kind=skill).

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import {
  DESCRIPTION_CAP,
  parseSkillMd,
  safeSkillName,
  saveSkill,
} from "./skills";
import {
  injectGitAuthToken,
  normalizeSkillImportSource,
} from "./skill-source";
import { parseJsonObject } from "../agent/brain-judgment";
import type { Provider } from "../providers/types";

export interface ImportedSkill {
  name: string;
  description: string;
  folder: string;
  location: "project" | "global";
  sourcePath: string;
  format: "clasp" | "cursor" | "plain";
}

export interface ImportSkillsResult {
  ok: boolean;
  imported: ImportedSkill[];
  skipped: string[];
  error?: string;
  note?: string;
}

/** Cursor / Agent Skills frontmatter:
 *  ---
 *  name: foo
 *  description: bar
 *  ---
 *  body…
 */
export function parseCursorSkillMd(raw: string): {
  name: string;
  description: string;
  body: string;
} | null {
  const text = String(raw || "").replace(/^\uFEFF/, "");
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!fm) return null;
  const head = fm[1];
  const body = fm[2].trim();
  let name = "";
  let description = "";
  for (const line of head.split(/\r?\n/)) {
    const n = /^name:\s*(.+)$/i.exec(line.trim());
    if (n) name = n[1].trim().replace(/^["']|["']$/g, "");
    const d = /^description:\s*(.+)$/i.exec(line.trim());
    if (d) {
      // YAML folded `>-` may leave `>-` on the line; take rest of block simply.
      description = d[1].trim().replace(/^>-\s*/, "").replace(/^["']|["']$/g, "");
    }
  }
  // Multi-line description under description: >-
  if (!description && /description:\s*>-?\s*$/im.test(head)) {
    const after = head.split(/description:\s*>-?\s*\r?\n/i)[1] || "";
    description = after
      .split(/\r?\n/)
      .filter((l) => l.trim() && !/^[a-zA-Z0-9_-]+:\s*/.test(l.trim()))
      .join(" ")
      .trim();
  }
  if (!name && !body) return null;
  return { name: name || "imported-skill", description: description.slice(0, 200), body };
}

export function parseAnySkillMd(raw: string): {
  name: string;
  description: string;
  body: string;
  format: "clasp" | "cursor" | "plain";
} {
  const clasp = parseSkillMd(raw);
  if (clasp.name && clasp.description) {
    return { ...clasp, format: "clasp" };
  }
  const cursor = parseCursorSkillMd(raw);
  if (cursor) {
    return { ...cursor, format: "cursor" };
  }
  // Plain markdown — title from first # heading.
  const title = /^#\s+(.+)$/m.exec(raw)?.[1]?.trim() || "imported-skill";
  const desc =
    raw
      .split(/\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("#") && !l.startsWith("---"))
      ?.slice(0, DESCRIPTION_CAP) || "Imported skill";
  return { name: title, description: desc, body: raw.trim(), format: "plain" };
}

function findSkillMdFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6 || out.length >= 80) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === ".git" || e.name === "node_modules" || e.name === "_archive") continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && /^skill\.md$/i.test(e.name)) out.push(full);
    }
  };
  // Prefer conventional agent skill trees before a full repo walk.
  const preferred = [
    path.join(root, "skills"),
    path.join(root, ".agents", "skills"),
    path.join(root, ".cursor", "skills"),
    path.join(root, ".claude", "skills"),
  ];
  for (const p of preferred) {
    if (fs.existsSync(p)) walk(p, 0);
  }
  if (!out.length) walk(root, 0);
  return out;
}

function materializeSource(
  source: string,
  opts?: { gitToken?: string },
): { root: string; cleanup?: string; note: string } {
  const norm = normalizeSkillImportSource(source);
  if (!norm.resolved) throw new Error("source is empty");

  if (norm.kind === "git") {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-skill-git-"));
    const authUrl = injectGitAuthToken(norm.resolved, opts?.gitToken);
    try {
      execFileSync("git", ["clone", "--depth", "1", authUrl, tmp], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        timeout: 180_000,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          // Avoid leaking token via credential helpers prompting.
          GIT_ASKPASS: "echo",
          // Skill packs (e.g. HyperFrames) may use LFS for demos — skip blobs.
          GIT_LFS_SKIP_SMUDGE: "1",
        },
      });
      return {
        root: tmp,
        cleanup: tmp,
        note: `cloned ${norm.label}${opts?.gitToken ? " (authenticated)" : ""}`,
      };
    } catch (err) {
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `git clone failed for ${norm.label}: ${msg}` +
          (opts?.gitToken
            ? ""
            : " — set a Git token in SETUP if this is a private repo"),
      );
    }
  }

  const abs = path.isAbsolute(norm.resolved)
    ? norm.resolved
    : path.resolve(norm.resolved);
  if (!fs.existsSync(abs)) throw new Error(`path not found: ${abs}`);
  return { root: abs, note: `local ${abs}` };
}

/**
 * Import one or many SKILL.md files from a path, skill folder, skills tree,
 * git URL, owner/repo, or `npx skills add owner/repo …`.
 */
export function importSkillsFromSource(opts: {
  source: string;
  destDir: string;
  location: "project" | "global";
  /** Only import this skill name (slug or folder name). */
  name?: string;
  /** Optional GitHub/GitLab token for private clones (never logged). */
  gitToken?: string;
}): ImportSkillsResult {
  let cleanup: string | undefined;
  try {
    const mat = materializeSource(opts.source, { gitToken: opts.gitToken });
    cleanup = mat.cleanup;
    const root = mat.root;
    const st = fs.statSync(root);
    let files: string[] = [];
    if (st.isFile()) {
      if (!/^skill\.md$/i.test(path.basename(root))) {
        return { ok: false, imported: [], skipped: [], error: "source file must be named SKILL.md" };
      }
      files = [root];
    } else {
      const direct = path.join(root, "SKILL.md");
      if (fs.existsSync(direct)) files = [direct];
      else files = findSkillMdFiles(root);
    }
    if (!files.length) {
      return {
        ok: false,
        imported: [],
        skipped: [],
        error:
          `no SKILL.md found under ${root}. ` +
          "Expected Agent Skills / Cursor / CLASP skill folders (SKILL.md).",
        note: mat.note,
      };
    }
    const want = opts.name ? safeSkillName(opts.name) : "";
    const imported: ImportedSkill[] = [];
    const skipped: string[] = [];
    for (const file of files) {
      const raw = fs.readFileSync(file, "utf8");
      const parsed = parseAnySkillMd(raw);
      const folderHint = path.basename(path.dirname(file));
      const name = safeSkillName(parsed.name || folderHint);
      if (want && name !== want && safeSkillName(folderHint) !== want) {
        skipped.push(`${file} (name filter)`);
        continue;
      }
      const desc = (parsed.description || name).slice(0, DESCRIPTION_CAP);
      const folder = saveSkill(opts.destDir, name, desc, parsed.body || raw);
      // Copy sibling reference files (non-SKILL.md) from source skill folder.
      const srcFolder = path.dirname(file);
      try {
        for (const sib of fs.readdirSync(srcFolder)) {
          if (/^skill\.md$/i.test(sib)) continue;
          const from = path.join(srcFolder, sib);
          if (!fs.statSync(from).isFile()) continue;
          if (sib.startsWith(".")) continue;
          fs.copyFileSync(from, path.join(folder, sib));
        }
      } catch {
        /* optional */
      }
      imported.push({
        name,
        description: desc,
        folder,
        location: opts.location,
        sourcePath: file,
        format: parsed.format,
      });
    }
    return {
      ok: imported.length > 0,
      imported,
      skipped,
      error: imported.length ? undefined : "nothing imported",
      note: mat.note,
    };
  } catch (err) {
    return {
      ok: false,
      imported: [],
      skipped: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (cleanup) {
      try {
        fs.rmSync(cleanup, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

export interface ImportedSkillCapsuleDraft {
  kind: "skill";
  title: string;
  trigger: string;
  essence: string;
  procedure: string;
  evidence: string;
  steps: string[];
  sourceSupported: string[];
  unresolved: string[];
  exactSnippets: string[];
  usedModel: boolean;
}

function importedSkillBody(skill: ImportedSkill): string {
  try {
    return fs.readFileSync(path.join(skill.folder, "SKILL.md"), "utf8");
  } catch {
    return skill.description;
  }
}

function compact(value: unknown, max: number): string {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function stringList(value: unknown, maxItems: number, maxChars = 700): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => compact(item, maxChars))
    .filter(Boolean)
    .slice(0, maxItems);
}

/**
 * Deterministic fallback. It preserves the imported procedure verbatim; it
 * does not pretend a pointer to skill_load is itself a reconstructive capsule.
 */
export function capsuleDraftFromSkill(skill: ImportedSkill): ImportedSkillCapsuleDraft {
  const body = importedSkillBody(skill);
  const parsed = parseAnySkillMd(body);
  const description = skill.description || skill.name;
  return {
    kind: "skill",
    title: skill.name,
    trigger: `When the task calls for this imported skill: ${description}`,
    essence:
      `Use the imported ${skill.name} method to ${description}. ` +
      "Apply the reconstructive procedure below; load the skill only for optional supporting files.",
    // The imported SKILL.md is already the bounded source object. Preserve the
    // complete procedure here: a fixed character cap can remove the exact
    // exception or terminal condition a receiver needs to reconstruct it.
    procedure: parsed.body || body,
    // The copied project skill is the durable object. Never anchor a capsule
    // to the importer's local source path; it may be moved or deleted.
    evidence: `title: imported skill ${skill.name}\nsite: CLASP skill store\nformat: ${skill.format}`,
    steps: [],
    sourceSupported: [
      `Procedure preserved from the imported ${skill.format} SKILL.md`,
    ],
    unresolved: [
      "Runtime and project compatibility remain unverified until this pending capsule is reviewed",
    ],
    exactSnippets: [],
    usedModel: false,
  };
}

const IMPORT_CAPSULE_SYSTEM = [
  "You compile an imported SKILL.md into a reconstructive CLASP capsule.",
  "Return ONLY JSON with: trigger:string, essence:string, steps:string[], sourceSupported:string[], unresolved:string[], exactSnippets:string[].",
  "The capsule must let another agent recognize and execute the core method without reopening SKILL.md.",
  "trigger is a precise activation situation including exclusions when important.",
  "essence is the smallest actionable decision/invariant, not a topic description or skill_load pointer.",
  "steps contain every reconstruction-critical observation, action, branch, checkpoint, and terminal condition in the source's order; use no fixed count.",
  "exactSnippets are short VERBATIM spans copied from SOURCE; never invent them.",
  "Keep optional reference-file details out of the hot capsule and name them under unresolved when needed.",
  "Preserve safety/preconditions and do not generalize beyond the imported source.",
].join("\n");

/** Model-owned semantic distill with a source-preserving fallback. */
export async function reasonCapsuleDraftFromSkill(
  skill: ImportedSkill,
  provider?: Provider | null,
): Promise<ImportedSkillCapsuleDraft> {
  const fallback = capsuleDraftFromSkill(skill);
  if (!provider) return fallback;
  const source = importedSkillBody(skill);
  try {
    const response = await provider.chat(
      [
        { role: "system", content: IMPORT_CAPSULE_SYSTEM },
        {
          role: "user",
          content: [
            `SKILL NAME: ${skill.name}`,
            `DECLARED DESCRIPTION: ${skill.description}`,
            `FORMAT: ${skill.format}`,
            `SOURCE SKILL.md:\n${source}`,
          ].join("\n\n"),
        },
      ],
      [],
      { maxTokens: 4_000, reasoning: { level: "mid", guidance: "" } },
    );
    const parsed = parseJsonObject(response.text);
    if (!parsed) return fallback;
    const steps = stringList(parsed.steps, 8, 900);
    const trigger = compact(parsed.trigger, 280);
    const essence = compact(parsed.essence, 600);
    if (steps.length < 3 || !trigger || !essence) return fallback;
    // Exact is genuinely exact: only keep snippets found in the imported file.
    const exactSnippets = stringList(parsed.exactSnippets, 8, 400).filter(
      (snippet) => snippet.length >= 8 && source.includes(snippet),
    );
    return {
      ...fallback,
      trigger,
      essence,
      steps,
      sourceSupported:
        stringList(parsed.sourceSupported, 10, 600).length > 0
          ? stringList(parsed.sourceSupported, 10, 600)
          : fallback.sourceSupported,
      unresolved: stringList(parsed.unresolved, 8, 600),
      exactSnippets,
      usedModel: true,
    };
  } catch {
    return fallback;
  }
}

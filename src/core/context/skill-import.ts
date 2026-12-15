// Import conventional Agent Skills / CLASP skills into .clasp/skills/
// and optionally mirror as a pending capsule (kind=skill).

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import {
  DESCRIPTION_CAP,
  loadSkill,
  parseSkillMd,
  readSkillReference,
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

/** lstat every existing component. realpath alone would silently follow a
 * linked skill, documentation subtree or destination outside the chosen root. */
function checkImportPath(candidate: string): fs.Stats | undefined {
  const full = path.resolve(candidate);
  const base = path.parse(full).root;
  let current = base;
  let info: fs.Stats | undefined;
  for (const part of full.slice(base.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    info = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!info) return undefined;
    if (info.isSymbolicLink() || (info.isFile() && info.nlink > 1)) {
      throw new Error("Skill import does not follow linked files or directories.");
    }
    if (current !== full && !info.isDirectory()) throw new Error("Expected a skill directory.");
  }
  return info;
}

function importTarget(folder: string, key: string): string {
  const parts = key.split("/");
  if (parts.some(part => !part || part.startsWith(".") || /[\\:\x00-\x1f]|[. ]$/.test(part))) {
    throw new Error("Invalid skill reference path.");
  }
  const file = path.resolve(folder, ...parts);
  const rel = path.relative(folder, file);
  if (!rel || path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep)) {
    throw new Error("Skill reference leaves its folder.");
  }
  const existing = checkImportPath(file);
  if (existing && !existing.isFile()) throw new Error("Expected a regular skill file.");
  return file;
}

/** Expand only names advertised by loadSkill. Store inert text, never permission
 * bits or an executable command. Preflight every destination before publishing. */
function publishImport(destDir: string, name: string, description: string, body: string,
    references: Map<string, string>): string {
  const base = path.resolve(destDir);
  const folder = path.join(base, name);
  if (path.dirname(folder) !== base || name === "_archive") throw new Error("Invalid skill folder.");
  const existing = checkImportPath(folder);
  if (existing && !existing.isDirectory()) throw new Error("Expected a skill directory.");
  const keys = [...references.keys(), "SKILL.md"];
  for (const key of keys) importTarget(folder, key);
  fs.mkdirSync(base, { recursive: true });
  checkImportPath(base);
  const staging = fs.mkdtempSync(path.join(base, ".clasp-import-"));
  try {
    const staged = saveSkill(staging, name, description, body);
    for (const [key, text] of references) {
      const file = importTarget(staged, key);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text, { flag: "wx" });
    }
    if (!checkImportPath(folder)) {
      fs.renameSync(staged, folder);
    } else {
      // Retain unrelated local notes and publish the descriptor last. Rename
      // replaces the directory entry without opening an existing file for write.
      for (const key of keys) {
        const file = importTarget(folder, key);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.renameSync(importTarget(staged, key), importTarget(folder, key));
      }
    }
    return folder;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function findSkillMdFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6 || out.length >= 80) return;
    let entries: fs.Dirent[];
    try {
      if (!checkImportPath(dir)?.isDirectory()) return;
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= 80) break;
      if (e.isSymbolicLink() || e.name === ".git" || e.name === "node_modules" || e.name === "_archive") continue;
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
    walk(p, 0);
  }
  if (!out.length) walk(root, 0);
  return out;
}

function materializeSource(
  source: string,
  opts?: { gitToken?: string },
): { root: string; cleanup?: string; note: string } {
  // A local path may contain spaces. CLI syntax splitting is only meaningful
  // for the remote installer forms, never a selected local file or directory.
  const local = source.trim();
  if (path.isAbsolute(local) || (/\s/.test(local) && !/^npx\s+skills\s+add\s+/i.test(local) && fs.existsSync(local))) {
    const root = path.resolve(local);
    if (!checkImportPath(root)) throw new Error("Local skill path is unavailable.");
    return { root, note: "local " + root };
  }
  const norm = normalizeSkillImportSource(source);
  if (!norm.resolved) throw new Error("source is empty");

  if (norm.kind === "git") {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-skill-git-"));
    const authUrl = injectGitAuthToken(norm.resolved, opts?.gitToken);
    try {
      execFileSync("git", ["clone", "--depth", "1", "--", authUrl, tmp], {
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
      const msg = opts?.gitToken ? "authenticated clone failed" : err instanceof Error ? err.message : String(err);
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
    const st = checkImportPath(root);
    if (!st) throw new Error("Skill source is unavailable.");
    let files: string[] = [];
    if (st.isFile()) {
      if (!/^skill\.md$/i.test(path.basename(root))) {
        return { ok: false, imported: [], skipped: [], error: "source file must be named SKILL.md" };
      }
      files = [root];
    } else {
      const direct = path.join(root, "SKILL.md");
      if (checkImportPath(direct)?.isFile()) files = [direct];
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
      const srcFolder = path.dirname(file);
      if (!checkImportPath(file)?.isFile()) throw new Error("Missing skill descriptor.");
      const skill = loadSkill(srcFolder);
      if (!skill) {
        skipped.push(file + " (missing or oversized SKILL.md)");
        continue;
      }
      const raw = skill.raw;
      const parsed = parseAnySkillMd(raw);
      const folderHint = path.basename(path.dirname(file));
      const name = safeSkillName(parsed.name || folderHint);
      if (want && name !== want && safeSkillName(folderHint) !== want) {
        skipped.push(`${file} (name filter)`);
        continue;
      }
      const desc = (parsed.description || name).slice(0, DESCRIPTION_CAP);
      const references = new Map<string, string>();
      for (const key of skill.references) {
        try {
          const info = checkImportPath(path.resolve(srcFolder, ...key.split("/")));
          if (!info?.isFile()) throw new Error("Expected a regular text file.");
          const text = readSkillReference(skill, key);
          if (text.includes("\0") || text.includes("\uFFFD")) throw new Error("Expected UTF-8 text.");
          references.set(key, text);
        } catch {
          skipped.push(name + "/" + key + " (unavailable, linked, oversized or non-text reference)");
        }
      }
      const folder = publishImport(opts.destDir, name, desc, parsed.body || raw, references);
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
    if (!checkImportPath(path.join(skill.folder, "SKILL.md"))?.isFile()) return skill.description;
    return loadSkill(skill.folder)?.raw || skill.description;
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

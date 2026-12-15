// Skills as files (HERMES pattern): a skill is a folder with a SKILL.md —
//   # SKILL: name
//   description: one line, <= 60 chars
//   <body: the procedure>
// plus optional sibling files that are progressive-disclosure references
// (listed by skill_load, read on demand). Global skills live at
// ~/.clasp/skills/<name>/, project skills at .clasp/skills/<name>/, and the
// skills that SHIP with the harness live at assets/skills/<name>/ (so a
// capability cannot depend on a user folder existing). Precedence is project >
// global > built-in: the first root holding a name wins, so a project skill
// overrides a shipped one by name. The built-in root is read-only — shipped
// procedures are never written to and never archived. The compiler serves only
// the name+description index; the model loads the full body via skill_load when
// relevant. Nothing is ever auto-deleted — forgetting moves the folder to
// _archive/.

import * as fs from "fs";
import * as path from "path";
import { claspHome } from "../paths";
import { isSecretPath } from "../security/secrets";

export type SkillLocation = "global" | "project" | "builtin";

export interface SkillRoot {
  location: SkillLocation;
  dir: string;
  /** Shipped source: read as often as you like, never written to, never archived. */
  readOnly?: boolean;
}

export interface SkillSummary {
  name: string;
  description: string;
  location: SkillLocation;
  /** Absolute path of the skill folder. */
  path: string;
}

export interface SkillContent extends SkillSummary {
  /** Full SKILL.md text, verbatim. */
  raw: string;
  /** Sibling files in the folder (progressive-disclosure references). */
  references: string[];
}

export const ARCHIVE_DIR = "_archive";
export const DESCRIPTION_CAP = 60;

/**
 * The shipped skills directory (`assets/skills`). Resolved the same way as the
 * calibration pack (receiver-calibration.ts): `__dirname`-relative first — from
 * `dist/core/context` that is the repo/app root, which is also where the
 * electron-builder `assets/**` entry lands — then `process.cwd()`. The
 * CLASP_BUILTIN_SKILLS override points the built-in root elsewhere and keeps
 * checks hermetic.
 */
export function builtinSkillsDir(): string {
  const override = (process.env.CLASP_BUILTIN_SKILLS || "").trim();
  if (override) return path.resolve(override);
  const candidates = [
    path.join(__dirname, "..", "..", "..", "assets", "skills"),
    path.join(process.cwd(), "assets", "skills"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

/** True when `dir` is the read-only shipped skills root. */
export function isBuiltinSkillsDir(dir: string): boolean {
  if (!dir) return false;
  return path.resolve(dir) === path.resolve(builtinSkillsDir());
}

/**
 * The roots to scan: project first, then global, then the shipped built-ins, so
 * the first root holding a name shadows the later ones (project > global >
 * built-in). Adding the built-in root is additive: nothing else about the scan
 * changes, and a project or global skill of the same name still wins.
 */
export function skillRoots(projectRoot?: string): SkillRoot[] {
  const roots: SkillRoot[] = [];
  if (projectRoot) roots.push({ location: "project", dir: path.join(projectRoot, ".clasp", "skills") });
  roots.push({ location: "global", dir: path.join(claspHome(), "skills") });
  roots.push({ location: "builtin", dir: builtinSkillsDir(), readOnly: true });
  return roots;
}

/** Filesystem-safe skill name ("Frob Widgets!" → "frob-widgets"). */
export function safeSkillName(name: string): string {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, "-")
      .replace(/^-+|-+$/g, "") || "skill"
  );
}

/** Parse a SKILL.md: name from `# SKILL: x`, description from the first
 *  `description:` line, body is everything after it. */
export function parseSkillMd(raw: string): { name: string; description: string; body: string } {
  const lines = raw.split("\n");
  let name = "";
  let description = "";
  let bodyStart = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const nameMatch = /^#\s*SKILL:\s*(.+)$/i.exec(line.trim());
    if (nameMatch && !name) {
      name = nameMatch[1].trim();
      bodyStart = i + 1;
      continue;
    }
    const descMatch = /^description:\s*(.+)$/i.exec(line.trim());
    if (descMatch && name && !description) {
      description = descMatch[1].trim();
      bodyStart = i + 1;
      continue;
    }
    if (name && description) break;
  }
  return { name, description, body: lines.slice(bodyStart).join("\n").trim() };
}

/** List active skills across roots (archive excluded). Project shadows
 *  global on name collision. */
export function listSkills(roots: SkillRoot[], requested?:string): SkillSummary[] {
  const safe=requested===undefined ? undefined : safeSkillName(requested);
  const seen = new Set<string>();
  const out: SkillSummary[] = [];
  for (const root of roots) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue; // No skills dir — fine.
    }
    for (const entry of entries) {
      if (requested!==undefined && entry.name!==safe && entry.name!==requested) continue;
      if (!entry.isDirectory() || entry.name === ARCHIVE_DIR || seen.has(entry.name)) continue;
      const folder = path.join(root.dir, entry.name);
      const file = path.join(folder, "SKILL.md");
      if (!fs.existsSync(file)) continue;
      let description = "";
      try {
        const info=fs.lstatSync(file);
        if (!info.isFile() || info.isSymbolicLink() || info.size > 2*1024*1024) continue;
        description = parseSkillMd(fs.readFileSync(file, "utf8")).description.replace(/\s+/g," ").slice(0,DESCRIPTION_CAP);
      } catch {
        // Unparseable skill still lists — with an empty description.
      }
      seen.add(entry.name);
      out.push({ name: entry.name, description, location: root.location, path: folder });
      if(requested!==undefined)return out;
    }
  }
  return out;
}

/** Find one skill by name, project first. */
export function findSkill(roots: SkillRoot[], name: string): SkillSummary | undefined {
  return listSkills(roots,name)[0];
}

/** Flat siblings and explicit documentation subtrees only. Return slash paths
 * on every platform so the model can reuse a listed name verbatim. */
function listReferences(folder:string):string[] {
  const refs:string[]=[];
  let nodes=0;
  function walk(rel:string,depth:number):void {
    if(depth>4 || nodes>=512 || refs.length>=96)return;
    let entries:fs.Dirent[];
    try { entries=fs.readdirSync(path.join(folder,rel),{withFileTypes:true}); } catch {return;}
    for(const entry of entries.sort((a,b)=>a.name.localeCompare(b.name))){
      if(++nodes>512 || refs.length>=96)break;
      const name=entry.name;
      if(name.startsWith(".") || /[\\/:]|[\x00-\x1f]/.test(name) || entry.isSymbolicLink())continue;
      const key=rel ? rel+"/"+name : name;
      if(key.length>360 || isSecretPath(key))continue;
      if(entry.isDirectory()){
        if(depth || /^(references|docs)$/i.test(name))walk(key,depth+1);
      }else if(entry.isFile() && name.toLowerCase()!=="skill.md" &&
          (!depth || /\.(?:md|txt|rst|csv|json|ya?ml)$/i.test(name)))refs.push(key);
    }
  }
  walk("",0);
  return refs.sort();
}

export function readSkillReference(skill: SkillContent, reference:string):string {
  const parts=reference.split("/");
  if (!skill.references.includes(reference) || isSecretPath(reference) ||
      parts.some(p=>!p || p.startsWith(".") || /[\\:]/.test(p)))throw new Error("Use a reference path listed by this skill");
  const base=fs.realpathSync(skill.path);
  let file=base;
  for(const part of parts){
    const target=path.join(file,part);
    if(fs.lstatSync(target).isSymbolicLink())throw new Error("Linked skill references are not supported");
    file=fs.realpathSync(target);
    const rel=path.relative(base,file);
    if(!rel || rel===".." || rel.startsWith(".."+path.sep) || path.isAbsolute(rel) || isSecretPath(rel))
      throw new Error("Reference is outside the skill documentation");
  }
  const stat=fs.statSync(file);
  if(!stat.isFile() || stat.nlink>1 || stat.size>512*1024)throw new Error("Expected a regular, unlinked text document up to 512 KiB");
  return fs.readFileSync(file,"utf8");
}

/** Load one skill, leaving reference contents cold until requested. */
export function loadSkill(folder: string): SkillContent | null {
  const file = path.join(folder, "SKILL.md");
  if (!fs.existsSync(file)) return null;
  const info=fs.lstatSync(file);
  if(!info.isFile() || info.isSymbolicLink() || info.size>2*1024*1024)return null;
  const raw = fs.readFileSync(file, "utf8");
  const parsed = parseSkillMd(raw);
  const references = listReferences(folder);
  return {
    name: parsed.name || path.basename(folder),
    description: parsed.description,
    location: "project", // caller-known; loadSkill only reads bytes
    path: folder,
    raw,
    references,
  };
}

/** Write a skill (create or overwrite SKILL.md). Description is capped at
 *  60 chars. Returns the folder path. */
export function saveSkill(dir: string, name: string, description: string, content: string): string {
  const safe = safeSkillName(name);
  const folder = path.join(dir, safe);
  fs.mkdirSync(folder, { recursive: true });
  const desc = description.trim().slice(0, DESCRIPTION_CAP);
  const raw = `# SKILL: ${safe}\ndescription: ${desc}\n\n${content.trim()}\n`;
  fs.writeFileSync(path.join(folder, "SKILL.md"), raw);
  return folder;
}

/** Build SKILL.md fields from a memory capsule (kind=skill). */
export function skillBodyFromCapsule(capsule: {
  title?: string;
  trigger?: string;
  essence?: string;
  procedure?: string;
}): { name: string; description: string; content: string } {
  const name = safeSkillName(String(capsule.title || "skill"));
  const description = String(capsule.trigger || capsule.essence || capsule.title || "skill")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, DESCRIPTION_CAP);
  const parts: string[] = [];
  const when = String(capsule.trigger || "").trim();
  const grasp = String(capsule.essence || "").trim();
  const enact = String(capsule.procedure || "").trim();
  if (when) parts.push(`## When\n${when}`);
  if (grasp) parts.push(`## Grasp\n${grasp}`);
  if (enact) parts.push(`## Enact\n${enact}`);
  const content = parts.join("\n\n") || grasp || when;
  return { name, description, content };
}

export interface MaterializeSkillResult {
  ok: boolean;
  name?: string;
  path?: string;
  /** exists | not-skill | not-approved | empty-body | error */
  skipped?: string;
  error?: string;
}

/**
 * Write an approved kind=skill capsule into .clasp/skills/<name>/SKILL.md
 * so it shows up on the SKILLS screen and in ## SKILLS.
 * Ingest usually lands skill *capsules* in MEMORY; this is the bridge.
 */
export function materializeCapsuleAsSkill(
  projectRoot: string,
  capsule: {
    kind?: string;
    status?: string;
    title?: string;
    trigger?: string;
    essence?: string;
    procedure?: string;
  },
  opts?: { overwrite?: boolean },
): MaterializeSkillResult {
  if (String(capsule.kind || "") !== "skill") {
    return { ok: false, skipped: "not-skill" };
  }
  const st = String(capsule.status || "");
  if (st !== "approved") {
    return { ok: false, skipped: "not-approved" };
  }
  const { name, description, content } = skillBodyFromCapsule(capsule);
  if (!content.trim()) {
    return { ok: false, skipped: "empty-body", name };
  }
  const dir = path.join(projectRoot, ".clasp", "skills");
  const folder = path.join(dir, name);
  const file = path.join(folder, "SKILL.md");
  if (fs.existsSync(file) && !opts?.overwrite) {
    return { ok: true, skipped: "exists", name, path: folder };
  }
  try {
    const saved = saveSkill(dir, name, description, content);
    return { ok: true, name, path: saved };
  } catch (err) {
    return {
      ok: false,
      name,
      skipped: "error",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Materialize all approved skill capsules that are missing as skill files. */
export function syncApprovedSkillCapsules(
  projectRoot: string,
  capsules: Array<{
    kind?: string;
    status?: string;
    title?: string;
    trigger?: string;
    essence?: string;
    procedure?: string;
  }>,
): { written: string[]; skipped: string[] } {
  const written: string[] = [];
  const skipped: string[] = [];
  for (const c of capsules) {
    if (String(c.kind || "") !== "skill") continue;
    if (String(c.status || "") !== "approved") continue;
    const res = materializeCapsuleAsSkill(projectRoot, c);
    if (res.ok && res.name && res.skipped !== "exists") written.push(res.name);
    else if (res.skipped) skipped.push(`${c.title || "?"}:${res.skipped}`);
  }
  return { written, skipped };
}

/** Archive a skill: move its folder into <dir>/_archive/ (never delete).
 *  A timestamp suffix keeps earlier archives of the same name. Returns the
 *  archive path, or null when the skill does not exist.
 *  The shipped built-in root is refused (returns null): callers iterate
 *  `skillRoots()` looking for the first root that holds the name, and a shipped
 *  procedure must never be moved out of `assets/skills`. */
export function forgetSkill(dir: string, name: string): string | null {
  if (isBuiltinSkillsDir(dir)) return null;
  const safe = safeSkillName(name);
  const folder = path.join(dir, safe);
  if (!fs.existsSync(folder)) return null;
  const archiveRoot = path.join(dir, ARCHIVE_DIR);
  fs.mkdirSync(archiveRoot, { recursive: true });
  let target = path.join(archiveRoot, safe);
  if (fs.existsSync(target)) {
    target = path.join(archiveRoot, `${safe}-${Date.now().toString(36)}`);
  }
  fs.renameSync(folder, target);
  return target;
}

/** Render the compiler's ## SKILLS block: name + 60-char description index
 *  only — bodies load via skill_load from the live schema. */
export function renderSkillIndex(skills: SkillSummary[]): string {
  if (!skills.length) return "";
  const lines = skills.map(
    (s) => `- ${s.name} — ${s.description || "(no description)"} [${s.location}]`,
  );
  return (
    "## SKILLS\n" +
    "Use skill_load from the live schema when useful (capability_open skills if needed). The brief decides form and scope. Check current tool availability. " +
    "Project overrides global, then built-in. Save with approval.\n" +
    lines.join("\n")
  );
}

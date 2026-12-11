// Skill tools — the model's path into the skills-as-files layer (see
// context/skills.ts). skill_load pulls a full SKILL.md on demand
// (progressive disclosure: the compiler serves only the index). skill_save
// writes a reusable procedure for future runs — project scope by default,
// global with `global: true`. skill_forget never deletes: it archives.
// skill_import pulls Cursor/Agent Skills (YAML frontmatter) or CLASP SKILL.md
// from a folder, git URL, owner/repo, or `npx skills add …`; optional asCapsule
// mirrors as pending memory.

import * as fs from "fs";
import * as path from "path";
import { isSecretPath, SECRET_PATH_REFUSAL } from "../security/secrets";
import {
  importSkillsFromSource,
  reasonCapsuleDraftFromSkill,
} from "../context/skill-import";
import {
  isRemoteSkillSource,
  normalizeSkillImportSource,
} from "../context/skill-source";
import { findSkill, forgetSkill, loadSkill, saveSkill, skillRoots } from "../context/skills";
import {
  foldDeprecatedContext,
  newCapsuleId,
  normalizeCapsule,
} from "../memory/capsule";
import { defaultContractForKind, enrichContractForCapsule, normalizeContract } from "../memory/contract";
import { assessCapsuleQuality, initialConfidenceFromQuality } from "../memory/quality";
import { compileB2FromProse, flattenB2, inferSourceSchema } from "../memory/schemas";
import { CapsuleStore, MergedCapsuleStore, openProjectMemoryStore } from "../memory/store";
import { claspHome } from "../paths";
import { Registry, ToolContext, ToolResult } from "./registry";
import type { Provider } from "../providers/types";

function scopeDir(ctx: ToolContext, global: boolean): string {
  return global ? path.join(claspHome(), "skills") : path.join(ctx.root, ".clasp", "skills");
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function memoryStoreFor(ctx: ToolContext, global: boolean): CapsuleStore | MergedCapsuleStore {
  // Prefer project store; global skills-as-capsule still land in project pending
  // unless we open global — keep project for discoverability with the import.
  void global;
  return openProjectMemoryStore(ctx.root);
}

export function registerSkillTools(
  registry: Registry,
  opts?: {
    getGitToken?: () => string | undefined;
    getProvider?: () => Provider | null | undefined;
  },
): void {
  registry.register({
    name: "skill_load",
    description:
      "Load the full content of a saved skill by name (the ## SKILLS block is " +
      "only an index). Returns SKILL.md and reference filenames. Pass reference " +
      "to read one listed sibling file, including built-in files outside the project.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "skill name from the ## SKILLS index" },
        reference: { type: "string", minLength: 1, description: "optional: exact sibling filename listed by skill_load" },
      },
      required: ["name"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const summary = findSkill(skillRoots(ctx.root), str(args.name));
      if (!summary) {
        return { ok: false, output: "", error: `no skill named "${str(args.name)}" in project, global, or built-in skills` };
      }
      const skill = loadSkill(summary.path);
      if (!skill) return { ok: false, output: "", error: `skill "${summary.name}" has no SKILL.md` };
      if (args.reference !== undefined) {
        const reference = str(args.reference);
        // Only a listed sibling of the winning skill is readable. Never turn
        // this into a general filesystem escape from the project's boundary.
        if (!reference || /[/\\:]/.test(reference) || !skill.references.includes(reference)) {
          return { ok: false, output: "", error: `reference must be a listed sibling filename for skill "${summary.name}"`, data: { references: skill.references } };
        }
        if (isSecretPath(reference)) return { ok: false, output: "", error: SECRET_PATH_REFUSAL };
        try {
          const folder = fs.realpathSync(summary.path);
          const file = fs.realpathSync(path.join(summary.path, reference));
          if (path.dirname(file) !== folder) {
            return { ok: false, output: "", error: "skill reference resolves outside its skill folder" };
          }
          if (isSecretPath(path.basename(file))) return { ok: false, output: "", error: SECRET_PATH_REFUSAL };
          return {
            ok: true,
            output: fs.readFileSync(file, "utf8"),
            data: { name: summary.name, location: summary.location, reference, references: skill.references },
          };
        } catch (error) {
          return { ok: false, output: "", error: `could not read skill reference: ${error instanceof Error ? error.message : String(error)}` };
        }
      }
      const refs = skill.references.length
        ? `\n\nReference files (load one with skill_load using the same name and reference filename):\n` +
          skill.references.map((r) => `- ${r}`).join("\n")
        : "";
      return {
        ok: true,
        output: skill.raw + refs,
        data: { name: summary.name, location: summary.location, references: skill.references },
      };
    },
    toolsets: ["core", "skills"],
  });

  registry.register({
    name: "skill_save",
    description:
      "Save a reusable procedure as a skill for future runs (any model, any " +
      "project when global). The host asks the user to approve before writing. " +
      "name = short slug; description = one line, max 60 chars (this is all " +
      "the ## SKILLS index shows — make it a cue); content = the procedure body. " +
      "Project scope by default; global: true saves to ~/.clasp/skills.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        description: { type: "string", description: "one line, max 60 chars" },
        content: { type: "string", description: "the procedure body (markdown)" },
        global: { type: "boolean", description: "save to ~/.clasp/skills instead of the project" },
      },
      required: ["name", "description", "content"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const global = args.global === true;
      const dir = scopeDir(ctx, global);
      const desc = str(args.description);
      const folder = saveSkill(dir, str(args.name), desc, String(args.content ?? ""));
      const truncated = desc.length > 60 ? " (description truncated to 60 chars)" : "";
      return {
        ok: true,
        output: `skill saved at ${folder}${truncated}`,
        data: { path: folder, location: global ? "global" : "project" },
      };
    },
    toolsets: ["core", "skills"],
  });

  registry.register({
    name: "skill_import",
    description:
      "Import Agent Skills / Cursor / CLASP SKILL.md folders into .clasp/skills. " +
      "source may be a local path, git URL, GitHub owner/repo, or `npx skills add owner/repo …` " +
      "(e.g. heygen-com/hyperframes). Remote clones need approval; private repos use SETUP git token. " +
      "Optionally mirror each import as a pending memory capsule (kind=skill) via asCapsule=true.",
    parameters: {
      type: "object",
      properties: {
        source: {
          type: "string",
          description:
            "path, git URL, owner/repo, or `npx skills add owner/repo [--full-depth]`",
        },
        name: {
          type: "string",
          description: "optional: only import this skill name/slug",
        },
        global: {
          type: "boolean",
          description: "import into ~/.clasp/skills instead of project",
        },
        asCapsule: {
          type: "boolean",
          description: "also store a pending kind=skill capsule in project memory",
        },
      },
      required: ["source"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const source = str(args.source);
      if (!source) {
        return { ok: false, output: "", error: "source is required" };
      }
      const norm = normalizeSkillImportSource(source);
      if (norm.kind === "git" || isRemoteSkillSource(source)) {
        const decision = await ctx.approval({
          tool: "skill_import",
          args: { source: norm.label },
          summary: `import skills from ${norm.label}`,
          reason: "clones an external repo and writes under .clasp/skills",
        });
        if (decision === "deny") {
          return { ok: false, output: "", error: "denied by user: remote skill import" };
        }
      }
      const global = args.global === true;
      const dest = scopeDir(ctx, global);
      const result = importSkillsFromSource({
        source,
        destDir: dest,
        location: global ? "global" : "project",
        name: str(args.name) || undefined,
        gitToken: opts?.getGitToken?.(),
      });
      if (!result.ok) {
        return {
          ok: false,
          output: "",
          error: result.error || "import failed",
          data: { skipped: result.skipped, note: result.note },
        };
      }
      const capsuleIds: string[] = [];
      const capsuleFailures: Array<{ skill: string; issues: string[] }> = [];
      if (args.asCapsule === true) {
        const store = memoryStoreFor(ctx, global);
        const now = Date.now();
        for (const skill of result.imported) {
          const draft = await reasonCapsuleDraftFromSkill(
            skill,
            opts?.getProvider?.() ?? null,
          );
          const compiledB2 = draft.steps.length >= 3
            ? {
                shape: "procedure" as const,
                body: "",
                steps: draft.steps,
              }
            : compileB2FromProse(draft.procedure, "skill");
          const b2 = compiledB2
            ? {
                ...compiledB2,
                calibration: {
                  source_supported: draft.sourceSupported,
                  unresolved: draft.unresolved,
                },
              }
            : undefined;
          const procedure = b2 ? flattenB2(b2) : draft.procedure;
          const capsule = normalizeCapsule(
            foldDeprecatedContext({
              id: newCapsuleId(),
              kind: "skill",
              title: draft.title,
              trigger: draft.trigger,
              essence: draft.essence,
              procedure,
              context: "",
              experience: "",
              evidence: draft.evidence,
              baseDependencies: [],
              relatedIds: [],
              confidence: 0.55,
              uses: 0,
              wins: 0,
              createdAt: now,
              updatedAt: now,
              status: "pending",
              capsuleHint: `skill-import:${skill.name}`,
              reconstructionContract: enrichContractForCapsule(
                normalizeContract(defaultContractForKind("skill"), "skill"),
                { kind: "skill" },
              ),
              exactAtoms: draft.exactSnippets.map((value) => ({
                kind: "snippet" as const,
                value,
                sourceRef: `imported ${skill.name}/SKILL.md`,
              })),
              b2: b2 || undefined,
              sourceSchema: inferSourceSchema("skill"),
              role: "depth",
            }),
          );
          const quality = assessCapsuleQuality(capsule, {
            allowScar: false,
            deferKeywordTaste: draft.usedModel,
          });
          if (!quality.ok) {
            capsuleFailures.push({
              skill: skill.name,
              issues: quality.issues
                .filter((issue) => issue.severity === "error")
                .map((issue) => `${issue.code}: ${issue.message}`),
            });
            continue;
          }
          capsule.confidence = initialConfidenceFromQuality(quality);
          // Pending imports must never merge straight into approved memory.
          capsuleIds.push(store.putById(capsule));
        }
      }
      const lines = result.imported.map(
        (s) => `- ${s.name} (${s.format}) → ${s.folder}`,
      );
      return {
        ok: true,
        output: [
          result.note ? `(${result.note})` : "",
          `imported ${result.imported.length} skill(s) into ${global ? "global" : "project"} skills:`,
          ...lines,
          result.skipped.length ? `skipped: ${result.skipped.join("; ")}` : "",
          capsuleIds.length
            ? `pending capsules: ${capsuleIds.join(", ")} — approve in MEMORY`
            : args.asCapsule === true
              ? "(asCapsule requested but no capsule passed quality — skills files still saved)"
              : "",
          capsuleFailures.length
            ? `capsule quality failures: ${capsuleFailures
                .map((row) => `${row.skill}: ${row.issues.join("; ")}`)
                .join(" | ")}`
            : "",
        ]
          .filter(Boolean)
          .join("\n"),
        data: {
          imported: result.imported.map((s) => ({
            name: s.name,
            format: s.format,
            path: s.folder,
            location: s.location,
          })),
          capsuleIds,
          capsuleFailures,
          skipped: result.skipped,
          note: result.note,
        },
      };
    },
    toolsets: ["core", "skills"],
  });

  registry.register({
    name: "skill_forget",
    description:
      "Retire a skill by archiving it: the folder moves to skills/_archive/ " +
      "(never deleted, so it can be restored by hand). Project scope by " +
      "default; global: true archives from ~/.clasp/skills.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        global: { type: "boolean", description: "archive from ~/.clasp/skills instead of the project" },
      },
      required: ["name"],
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const global = args.global === true;
      const target = forgetSkill(scopeDir(ctx, global), str(args.name));
      if (!target) {
        return { ok: false, output: "", error: `no active skill named "${str(args.name)}" in ${global ? "global" : "project"} scope` };
      }
      return { ok: true, output: `skill archived to ${target}`, data: { archivedTo: target } };
    },
    toolsets: ["core", "skills"],
  });
}

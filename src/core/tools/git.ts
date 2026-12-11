// Git tools — rugged VCS inspection + gated commit. All confined to the
// project root; mutating git always requires human approval.

import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { promisify } from "util";
import { Registry, ToolContext, ToolResult } from "./registry";

const execFileAsync = promisify(execFile);
const MAX_OUT = 80_000;

function cap(text: string): string {
  if (text.length <= MAX_OUT) return text;
  return `${text.slice(0, MAX_OUT)}\n… [${text.length - MAX_OUT} chars omitted]`;
}

async function git(
  root: string,
  args: string[],
  timeoutMs = 60_000,
): Promise<{ ok: boolean; output: string; code: number | null }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd: root,
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      encoding: "utf8",
    });
    const output = cap(`${stdout || ""}${stderr ? `\n[stderr]\n${stderr}` : ""}`.trim());
    return { ok: true, output: output || "(empty)", code: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number; message?: string };
    const output = cap(
      `${e.stdout || ""}${e.stderr ? `\n${e.stderr}` : ""}${!e.stdout && !e.stderr ? (e.message || String(err)) : ""}`.trim(),
    );
    return { ok: false, output: output || "git failed", code: e.code ?? null };
  }
}

function isGitRepo(root: string): boolean {
  return fs.existsSync(path.join(root, ".git"));
}

/** Whether the project root already has a .git directory. */
export function projectHasGit(root: string): boolean {
  return isGitRepo(root);
}

/**
 * Create a git repo in the project folder when missing.
 * Soft initial commit of current files so git_diff works after edits.
 * Never fatal — returns { created:false, error } on failure.
 */
export async function ensureProjectGitRepo(
  root: string,
): Promise<{ created: boolean; already: boolean; error?: string; output?: string }> {
  const abs = path.resolve(String(root || "").trim());
  if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    return { created: false, already: false, error: `folder not found: ${root}` };
  }
  if (isGitRepo(abs)) {
    return { created: false, already: true, output: "already a git repository" };
  }
  const init = await git(abs, ["init"]);
  if (!init.ok) {
    return { created: false, already: false, error: `git init failed: ${init.output}` };
  }
  // Local identity only for this repo — avoids global config mutation.
  await git(abs, ["config", "user.email", "clasp@local"]);
  await git(abs, ["config", "user.name", "CLASP"]);
  const add = await git(abs, ["add", "-A"]);
  if (!add.ok) {
    return {
      created: true,
      already: false,
      error: `git init ok, but git add failed: ${add.output}`,
      output: init.output,
    };
  }
  const commit = await git(abs, [
    "commit",
    "-m",
    "clasp: initial workspace snapshot",
    "--allow-empty",
  ]);
  if (!commit.ok) {
    return {
      created: true,
      already: false,
      error: `git init ok, but initial commit failed: ${commit.output}`,
      output: init.output,
    };
  }
  return {
    created: true,
    already: false,
    output: `git init + initial commit in ${abs}`,
  };
}

export function registerGitTools(registry: Registry, opts?: { getRoot?: () => string }): void {
  const available = (): boolean => !opts?.getRoot || isGitRepo(opts.getRoot());
  registry.register({
    name: "git_status",
    description:
      "Show git status (branch, staged/unstaged/untracked) for the project. Read-only.",
    parameters: { type: "object", properties: {} },
    handler: async (_args, ctx): Promise<ToolResult> => {
      if (!isGitRepo(ctx.root)) {
        return { ok: false, output: "", error: "not a git repository (no .git in project root)" };
      }
      const res = await git(ctx.root, ["status", "--short", "--branch"]);
      return { ok: res.ok, output: res.ok ? res.output : "", error: res.ok ? undefined : res.output, data: { code: res.code } };
    },
    toolsets: ["git", "core"],
    tier: "git",
    availability: available,
  });

  registry.register({
    name: "git_diff",
    description:
      "Show git diff. Use staged=true for --cached. Optional path limits the diff. Read-only.",
    parameters: {
      type: "object",
      properties: {
        staged: { type: "boolean", description: "if true, show staged diff (--cached)" },
        path: { type: "string", description: "optional project-relative path to limit the diff" },
      },
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      if (!isGitRepo(ctx.root)) {
        return { ok: false, output: "", error: "not a git repository" };
      }
      const cmd = ["diff"];
      if (args.staged === true || args.staged === "true") cmd.push("--cached");
      const p = String(args.path ?? "").trim();
      if (p) {
        cmd.push("--", p.replace(/\\/g, "/"));
      }
      const res = await git(ctx.root, cmd);
      return {
        ok: res.ok,
        output: res.ok ? (res.output || "(no diff)") : "",
        error: res.ok ? undefined : res.output,
      };
    },
    toolsets: ["git", "core"],
    tier: "git",
    availability: available,
  });

  registry.register({
    name: "git_log",
    description: "Show recent git commits (oneline). Read-only.",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "integer", description: "max commits (default 15, max 50)" },
      },
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      if (!isGitRepo(ctx.root)) {
        return { ok: false, output: "", error: "not a git repository" };
      }
      const n = Math.max(1, Math.min(50, Number(args.limit ?? 15) || 15));
      const res = await git(ctx.root, ["log", `-n${n}`, "--oneline", "--decorate"]);
      return { ok: res.ok, output: res.ok ? res.output : "", error: res.ok ? undefined : res.output };
    },
    toolsets: ["git", "core"],
    tier: "git",
    availability: available,
  });

  registry.register({
    name: "git_commit",
    description:
      "Stage optional paths (or -A when all=true) and create a commit with the given message. " +
      "Requires human approval. Never force-pushes or amends.",
    parameters: {
      type: "object",
      properties: {
        message: { type: "string", description: "commit message" },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "paths to stage (project-relative). Ignored if all=true.",
        },
        all: {
          type: "boolean",
          description: "if true, git add -A before commit",
        },
      },
      required: ["message"],
    },
    handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
      if (!isGitRepo(ctx.root)) {
        return { ok: false, output: "", error: "not a git repository" };
      }
      const message = String(args.message ?? "").trim();
      if (!message) return { ok: false, output: "", error: "commit message is required" };

      const decision = await ctx.approval({
        tool: "git_commit",
        args: { message, paths: args.paths, all: args.all },
        summary: `git commit: ${message.slice(0, 80)}`,
        reason: "creates a git commit in the project",
      });
      if (decision === "deny") {
        return { ok: false, output: "", error: "denied by user" };
      }

      if (args.all === true || args.all === "true") {
        const add = await git(ctx.root, ["add", "-A"]);
        if (!add.ok) return { ok: false, output: "", error: `git add -A failed: ${add.output}` };
      } else if (Array.isArray(args.paths) && args.paths.length) {
        const paths = args.paths.map((p) => String(p).replace(/\\/g, "/"));
        const add = await git(ctx.root, ["add", "--", ...paths]);
        if (!add.ok) return { ok: false, output: "", error: `git add failed: ${add.output}` };
      }

      const res = await git(ctx.root, ["commit", "-m", message]);
      return {
        ok: res.ok,
        output: res.ok ? res.output : "",
        error: res.ok ? undefined : res.output,
      };
    },
    toolsets: ["git", "core"],
    tier: "git",
    dangerous: true,
    mutates: true,
    availability: available,
  });
}

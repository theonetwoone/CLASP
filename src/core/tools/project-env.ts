// Project-local install environment — never pollute the user's global Python/npm.
// Python packages → <project>/.venv
// Node packages → project node_modules (cwd already project root; strip -g)

import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";

export function projectVenvPaths(root: string): {
  dir: string;
  python: string;
  pip: string;
} {
  const dir = path.join(root, ".venv");
  const isWin = process.platform === "win32";
  return {
    dir,
    python: isWin
      ? path.join(dir, "Scripts", "python.exe")
      : path.join(dir, "bin", "python"),
    pip: isWin
      ? path.join(dir, "Scripts", "pip.exe")
      : path.join(dir, "bin", "pip"),
  };
}

/** Create <root>/.venv if missing. Uses `python -m venv` (or py -3 on Windows). */
export function ensureProjectVenv(root: string): {
  ok: boolean;
  python: string;
  pip: string;
  created: boolean;
  error?: string;
} {
  const paths = projectVenvPaths(root);
  if (fs.existsSync(paths.python)) {
    return { ok: true, python: paths.python, pip: paths.pip, created: false };
  }
  fs.mkdirSync(root, { recursive: true });
  const candidates: Array<[string, string[]]> =
    process.platform === "win32"
      ? [
          ["py", ["-3", "-m", "venv", paths.dir]],
          ["python", ["-m", "venv", paths.dir]],
          ["python3", ["-m", "venv", paths.dir]],
        ]
      : [
          ["python3", ["-m", "venv", paths.dir]],
          ["python", ["-m", "venv", paths.dir]],
        ];
  let lastErr = "no python interpreter found";
  for (const [bin, args] of candidates) {
    try {
      execFileSync(bin, args, {
        cwd: root,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        timeout: 120_000,
      });
      if (fs.existsSync(paths.python)) {
        return { ok: true, python: paths.python, pip: paths.pip, created: true };
      }
      lastErr = `venv created but python missing at ${paths.python}`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
  }
  return {
    ok: false,
    python: paths.python,
    pip: paths.pip,
    created: false,
    error: lastErr,
  };
}

/** True when the command installs packages or pulls external skill packs. */
export function isPackageInstallCommand(command: string): boolean {
  const c = String(command || "");
  return (
    /\b(npm|pnpm|yarn|bun)\s+(install|i|add)\b/i.test(c) ||
    /\bnpm\s+i\b/i.test(c) ||
    /\bpip(\d+)?\s+install\b/i.test(c) ||
    /\bpython(\d+(\.\d+)?)?\s+-m\s+pip\s+install\b/i.test(c) ||
    /\buv\s+pip\s+install\b/i.test(c) ||
    /\bnpx\s+skills\s+add\b/i.test(c) ||
    /\bnpx\s+hyperframes\s+skills\b/i.test(c)
  );
}

export function isGlobalPackageInstall(command: string): boolean {
  const c = String(command || "");
  return (
    /\bnpm\s+(-g|--global)\b/i.test(c) ||
    /\bnpm\s+(install|i|add)\b[^\n]*\s(-g|--global)\b/i.test(c) ||
    /\bpip(\d+)?\s+install\b[^\n]*\s--user\b/i.test(c) ||
    /\bpython[^\n]*-m\s+pip\s+install\b[^\n]*\s--user\b/i.test(c)
  );
}

/**
 * Changes outside the project that install/update software for the whole machine
 * or user profile. These must always ask for one explicit approval, even when
 * package-install auto-approval or Full Access is enabled. The workspace-local
 * path (`npm install`, project `.venv` pip) is intentionally not in this list.
 */
export function isGlobalDependencyChange(command: string): boolean {
  const c = String(command || "");
  const patterns: Array<[RegExp, string]> = [
    [/\bnpm\s+(-g|--global)\b/i, "npm global install"],
    [/\bnpm\s+(?:install|i|add)\b[^\n]*\s(?:-g|--global)\b/i, "npm global install"],
    [/\bpnpm\s+(?:add|install)\b[^\n]*\s(?:-g|--global)\b/i, "pnpm global install"],
    [/\bpnpm\s+add\s+-g\b/i, "pnpm global install"],
    [/\byarn\s+global\s+add\b/i, "Yarn global add"],
    [/\bpip(\d+)?\s+install\b[^\n]*\s(?:--user|--prefix)\b/i, "pip user/prefix install"],
    [/\bpython[^\n]*-m\s+pip\s+install\b[^\n]*\s(?:--user|--prefix)\b/i, "pip user/prefix install"],
    [/\bpipx\s+install\b/i, "pipx global install"],
    [/\bpipx\s+upgrade\b/i, "pipx global upgrade"],
    [/\buv\s+tool\s+(?:install|upgrade)\b/i, "uv global tool install"],
    [/\buv\s+pip\s+install\b[^\n]*\s--system\b/i, "uv system Python install"],
    [/\bcargo\s+install\b/i, "cargo global binary install"],
    [/\brustup\s+(?:default|update|toolchain\s+(?:install|add)|component\s+(?:add|install)|target\s+add)\b/i, "rustup global toolchain change"],
    [/\b(?:winget|choco|chocolatey|scoop|apt|apt-get|dnf|yum|apk|brew)\s+(?:install|upgrade|update)\b/i, "system package-manager change"],
    [/\b(?:conda|mamba)\s+install\b/i, "Conda global install"],
    [/\b(?:nvm|pyenv|rbenv)\s+install\b/i, "global runtime manager install"],
    [/\bdotnet\s+tool\s+(?:install|update)\b[^\n]*(?:-g|--global)\b/i, "dotnet global tool install"],
    [/\bgo\s+install\b[^\n]*@/i, "Go global binary install"],
    [/\bnpm\s+link\b/i, "global npm link"],
    [/\bgit\s+config\s+--global\b/i, "Git global configuration change"],
    [/\b(?:npm|pnpm|yarn|pip|python[^\s]*)\s+config\s+set\b/i, "package-manager global configuration change"],
    [/\b(?:Install-Module|Install-Package)\b/i, "PowerShell global package install"],
    [/\bsetx\b/i, "persistent user environment change"],
  ];
  return patterns.some(([pattern]) => pattern.test(c));
}

export function globalDependencyChangeReason(command: string): string {
  const c = String(command || "");
  const patterns: Array<[RegExp, string]> = [
    [/\bnpm\s+(-g|--global)\b/i, "a global npm package"],
    [/\bpnpm\s+(?:add|install)\b[^\n]*\s(?:-g|--global)\b/i, "a global pnpm package"],
    [/\byarn\s+global\s+add\b/i, "a global Yarn package"],
    [/\bpipx\s+(?:install|upgrade)\b/i, "a global pipx tool"],
    [/\buv\s+tool\s+(?:install|upgrade)\b/i, "a global uv tool"],
    [/\buv\s+pip\s+install\b[^\n]*\s--system\b/i, "the system Python environment"],
    [/\bcargo\s+install\b/i, "a global cargo binary"],
    [/\brustup\b/i, "the machine Rust toolchain set"],
    [/\b(?:winget|choco|scoop|apt|apt-get|dnf|yum|apk|brew)\b/i, "the system package set"],
    [/\b(?:conda|mamba)\s+install\b/i, "the Conda base environment"],
    [/\b(?:nvm|pyenv|rbenv)\s+install\b/i, "the global runtime manager"],
    [/\bdotnet\s+tool\s+(?:install|update)\b/i, "a global .NET tool"],
    [/\bgo\s+install\b[^\n]*@/i, "a global Go binary"],
    [/\bnpm\s+link\b/i, "a global npm link"],
    [/\bgit\s+config\s+--global\b/i, "the global Git configuration"],
    [/\b(?:Install-Module|Install-Package)\b/i, "the global PowerShell package set"],
    [/\bsetx\b/i, "the persistent user environment"],
  ];
  const hit = patterns.find(([pattern]) => pattern.test(c));
  return `This installs or changes ${hit?.[1] || "software outside this project"} for the whole machine/user profile, not just the workspace. This is a permanent global change and must be approved explicitly for this exact command. Prefer a project-local install unless the global tool is genuinely required.`;
}


/**
 * Rewrite install commands to stay inside the project:
 * - Python → project .venv pip/python
 * - npm -g → strip -g (project node_modules)
 */
export function rewriteInstallForProjectEnv(
  command: string,
  root: string,
): { command: string; notes: string[]; error?: string } {
  let cmd = String(command || "").trim();
  const notes: string[] = [];

  if (isGlobalPackageInstall(cmd)) {
    const stripped = cmd
      .replace(/\s(-g|--global)\b/gi, "")
      .replace(/\s--user\b/gi, "")
      .replace(/\s+/g, " ")
      .trim();
    notes.push("stripped global/-g/--user flags — installs stay in the project");
    cmd = stripped;
  }

  const needsPy =
    /\bpip(\d+)?\s+install\b/i.test(cmd) ||
    /\bpython(\d+(\.\d+)?)?\s+-m\s+pip\s+install\b/i.test(cmd) ||
    /\buv\s+pip\s+install\b/i.test(cmd);

  if (needsPy) {
    const venv = ensureProjectVenv(root);
    if (!venv.ok) {
      return {
        command: cmd,
        notes,
        error:
          `project .venv required for pip installs but could not be created: ${venv.error}. ` +
          "Install Python 3, then retry.",
      };
    }
    if (venv.created) notes.push(`created project venv at ${path.join(root, ".venv")}`);
    const qPython = `"${venv.python}"`;
    if (/\bpython(\d+(\.\d+)?)?\s+-m\s+pip\s+install\b/i.test(cmd)) {
      cmd = cmd.replace(
        /\bpython(\d+(\.\d+)?)?\s+-m\s+pip\s+install\b/i,
        `${qPython} -m pip install`,
      );
    } else if (/\buv\s+pip\s+install\b/i.test(cmd)) {
      // Keep uv but target the venv python.
      cmd = cmd.replace(/\buv\s+pip\s+install\b/i, `uv pip install --python ${qPython}`);
    } else {
      cmd = cmd.replace(/\bpip(\d+)?\s+install\b/i, `${qPython} -m pip install`);
    }
    notes.push("pip install uses project .venv (not global Python)");
  }

  if (/\b(npm|pnpm|yarn|bun)\s+(install|i|add)\b/i.test(cmd) || /\bnpm\s+i\b/i.test(cmd)) {
    notes.push("node packages install into this project's node_modules");
  }

  if (/\bnpx\s+skills\s+add\b/i.test(cmd)) {
    notes.push(
      "prefer skill_import / SKILLS → IMPORT for CLASP (.clasp/skills); " +
        "npx skills add writes agent skill trees under the project",
    );
  }

  return { command: cmd, notes };
}

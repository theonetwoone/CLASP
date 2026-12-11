/**
 * GUI applications inherit a stale PATH from Explorer. Developer toolchains are
 * commonly installed into per-user directories that the shell never receives:
 * `%USERPROFILE%\.cargo\bin`, `%APPDATA%\npm`, `~/.local/bin`, etc.
 *
 * This helper returns those directories only when they exist. It is used by both
 * shell execution and the environment probe so `cargo` cannot be "not recognized"
 * in one place and absent in the other.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export function toolchainPathDirs(): string[] {
  const home = os.homedir();
  const candidates = process.platform === "win32"
    ? [
        path.join(home, ".cargo", "bin"),
        path.join(home, ".bun", "bin"),
        path.join(home, ".deno", "bin"),
        path.join(home, ".local", "bin"),
        path.join(home, "AppData", "Roaming", "npm"),
        path.join(home, "AppData", "Local", "Microsoft", "WindowsApps"),
        path.join(home, "AppData", "Local", "Programs", "Python", "Python312", "Scripts"),
        path.join(home, "AppData", "Local", "Programs", "Python", "Python311", "Scripts"),
      ]
    : [
        path.join(home, ".cargo", "bin"),
        path.join(home, ".local", "bin"),
        path.join(home, "bin"),
        "/usr/local/bin",
      ];
  return candidates.filter((candidate) => {
    try {
      return fs.statSync(candidate).isDirectory();
    } catch {
      return false;
    }
  });
}

/** Prepend standard user toolchain dirs without replacing or reordering PATH. */
export function augmentedToolchainPath(current: string | undefined): string {
  const existing = String(current || "");
  const seen = new Set(
    existing
      .split(path.delimiter)
      .map((entry) => path.resolve(entry).toLowerCase())
      .filter(Boolean),
  );
  const additions: string[] = [];
  for (const candidate of toolchainPathDirs()) {
    const normalized = path.resolve(candidate).toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    additions.push(candidate);
  }
  return [...additions, existing].filter(Boolean).join(path.delimiter);
}

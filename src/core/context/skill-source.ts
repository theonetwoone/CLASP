// Normalize skill import sources: local paths, git URLs, owner/repo,
// and `npx skills add owner/repo …` (skills.sh / HyperFrames style).

export interface NormalizedSkillSource {
  /** git clone URL or absolute/relative filesystem path */
  resolved: string;
  kind: "git" | "path";
  /** Human label for UI / approval summaries */
  label: string;
  /** Original input after light trim */
  raw: string;
}

const FLAG_RE =
  /\s+--(full-depth|all|global|yes|y|agent(?:=|\s+)\S+|skill(?:=|\s+)\S+|-g)\b/gi;

/**
 * Turn importer / tool input into a clone URL or local path.
 * Examples:
 *   heygen-com/hyperframes
 *   npx skills add heygen-com/hyperframes --full-depth
 *   https://github.com/heygen-com/hyperframes.git
 *   C:\skills\my-skill\SKILL.md
 */
export function normalizeSkillImportSource(input: string): NormalizedSkillSource {
  let raw = String(input ?? "").trim();
  if (!raw) {
    return { resolved: "", kind: "path", label: "", raw: "" };
  }

  // `npx skills add <spec> [flags…]`
  const npx = /^npx\s+skills\s+add\s+(.+)$/i.exec(raw);
  if (npx) {
    raw = npx[1].trim();
  }

  // Drop common installer flags; keep the first token as the spec.
  raw = raw.replace(FLAG_RE, " ").replace(/\s+/g, " ").trim();
  const first = raw.split(/\s+/)[0] || raw;

  if (/^https?:\/\//i.test(first) || /^git@/i.test(first) || /\.git$/i.test(first)) {
    return { resolved: first, kind: "git", label: first, raw: input.trim() };
  }

  // GitHub-style owner/repo (optional .git suffix already handled).
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(first)) {
    const url = `https://github.com/${first.replace(/\.git$/i, "")}.git`;
    return { resolved: url, kind: "git", label: first, raw: input.trim() };
  }

  return { resolved: first, kind: "path", label: first, raw: input.trim() };
}

/**
 * Inject a token into an https git URL for private clones.
 * Never log the return value — it embeds the secret.
 */
export function injectGitAuthToken(cloneUrl: string, token?: string): string {
  const t = String(token || "").trim();
  if (!t) return cloneUrl;
  const m = /^(https:\/\/)([^/@]+@)?([^/]+)\/(.+)$/i.exec(cloneUrl.trim());
  if (!m) return cloneUrl;
  // Prefer x-access-token (GitHub) / oauth2 style; works for many hosts.
  return `${m[1]}x-access-token:${encodeURIComponent(t)}@${m[3]}/${m[4]}`;
}

export function isRemoteSkillSource(input: string): boolean {
  return normalizeSkillImportSource(input).kind === "git";
}

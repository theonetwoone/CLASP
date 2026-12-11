import * as fs from "fs";
import * as path from "path";

export type WorkspacePathExclusion =
  | "outside-root"
  | "clasp-store"
  | "dependency"
  | "generated"
  | "cache"
  | "test-output";

/** One isolation policy for every ordinary workspace discovery surface.
 * Explicit history/import code intentionally does not use this policy. */
export interface WorkspacePathPolicy {
  readonly version: 1;
  exclusion(root: string, candidate: string): WorkspacePathExclusion | undefined;
  isExcluded(root: string, candidate: string): boolean;
  shouldDescend(root: string, candidate: string): boolean;
}

const CLASSIFIED = new Map<string, WorkspacePathExclusion>([
  ["node_modules", "dependency"], ["vendor", "dependency"], [".venv", "dependency"], ["venv", "dependency"],
  ["dist", "generated"], ["build", "generated"], ["release", "generated"], ["out", "generated"],
  ["generated", "generated"], ["artifacts", "generated"],
  [".cache", "cache"], ["cache", "cache"], ["tmp", "cache"], ["temp", "cache"],
  ["__pycache__", "cache"], [".next", "cache"], [".nuxt", "cache"], [".turbo", "cache"],
  [".pytest_cache", "cache"], [".mypy_cache", "cache"], ["chrome_test_profile", "cache"],
  ["coverage", "test-output"], ["test-results", "test-output"], ["test-output", "test-output"],
  ["benchmark-runs", "test-output"], ["test-artifacts", "test-output"], ["playwright-report", "test-output"],
]);

function segmentsInside(root: string, candidate: string): string[] | null {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  if (rel === "") return [];
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).filter(Boolean).map((part) => part.toLowerCase());
}

function exclusion(root: string, candidate: string): WorkspacePathExclusion | undefined {
  const segments = segmentsInside(root, candidate);
  if (segments === null) return "outside-root";
  // Legacy staging copies stay on disk for existing deliverables, but are not
  // new source discoveries. Explicit file references remain usable.
  if (segments.length === 1 && (segments[0] === "clasp-attachments.json" || /^clasp-attach-\d+\.(?:png|jpe?g|webp|gif)$/.test(segments[0]))) return "generated";
  for (const segment of segments) {
    // Includes copied stores such as "gemini run .clasp". They are history,
    // never living project source, regardless of where the copy was placed.
    if (segment === ".clasp" || segment.endsWith(" .clasp")) return "clasp-store";
    if (segment === ".git" || segment.startsWith(".git")) return "cache";
    const classified = CLASSIFIED.get(segment);
    if (classified) return classified;
    if (/^chrome[_-]?.*profile$/i.test(segment)) return "cache";
  }
  return undefined;
}

export const defaultWorkspacePathPolicy: WorkspacePathPolicy = Object.freeze({
  version: 1 as const,
  exclusion,
  isExcluded: (root: string, candidate: string) => exclusion(root, candidate) !== undefined,
  shouldDescend: (root: string, candidate: string) => exclusion(root, candidate) === undefined,
});

export function workspacePathExclusion(root: string, candidate: string): WorkspacePathExclusion | undefined {
  return defaultWorkspacePathPolicy.exclusion(root, candidate);
}

export function isWorkspacePathExcluded(root: string, candidate: string): boolean {
  return defaultWorkspacePathPolicy.isExcluded(root, candidate);
}

/**
 * Why a subtree is out of scope, and the tool that actually reaches it.
 *
 * This is the same switch the enforcement uses — one source of truth — so a
 * refusal message can never drift from the rule that produced it. It is a
 * mechanical routing fact (category → owning tool), not a keyword list or a
 * taste detector: nothing here judges content.
 */
export interface WorkspaceExclusionRoute {
  /** Short, factual reason this subtree is not ordinary project source. */
  reason: string;
  /** Tools that legitimately reach this content. Empty means no model route by design. */
  tools: readonly string[];
  /** Extra routing that only exists in one mode. */
  note?: string;
}

export const WORKSPACE_EXCLUSION_ROUTES: Readonly<Record<WorkspacePathExclusion, WorkspaceExclusionRoute>> = Object.freeze({
  "outside-root": {
    reason: "resolves outside this run's workdir",
    tools: [],
    note: "A path outside the workdir needs the user's own action; ordinary file tools are rooted at the workdir.",
  },
  "clasp-store": {
    reason: "CLASP's own session/evidence/improvement/skill store, never project source",
    tools: ["evidence_open", "memory_list", "memory_read", "memory_usage", "skill_load"],
    note: "In Evolve Mode this store is also directly readable with self_read(root=workdir) or self_inspect.",
  },
  dependency: {
    reason: "installed dependency, not project source",
    tools: [],
    note: "Read a specific dependency file by exact path when the task genuinely needs it; discovery skips it.",
  },
  generated: {
    reason: "build output or generated artifact",
    tools: [],
    note: "Regenerate it with the project's build command instead of scanning it.",
  },
  cache: {
    reason: "cache, temporary state, or version-control internals",
    tools: ["git_status", "git_diff", "git_log"],
  },
  "test-output": {
    reason: "test or benchmark output",
    tools: [],
    note: "Re-run the named check instead of reading its stored output.",
  },
});

export interface WorkspaceExclusionRouteHit extends WorkspaceExclusionRoute {
  exclusion: WorkspacePathExclusion;
}

/** Route for a concrete candidate path, or undefined when it is in scope. */
export function workspaceExclusionRoute(root: string, candidate: string): WorkspaceExclusionRouteHit | undefined {
  const kind = exclusion(root, candidate);
  if (!kind) return undefined;
  return { exclusion: kind, ...WORKSPACE_EXCLUSION_ROUTES[kind] };
}

/** One actionable sentence: what this is, and what reaches it instead. */
export function renderExclusionRoute(route: WorkspaceExclusionRoute): string {
  const reach = route.tools.length
    ? `Reachable with: ${route.tools.join(", ")}.`
    : "No model-facing tool reaches this by design.";
  return `${route.reason}. ${reach}${route.note ? ` ${route.note}` : ""}`;
}

/**
 * Sub-routes inside the CLASP store. The store as a whole is excluded from
 * workspace discovery, but parts of it ARE the model's own state, and a run
 * that cannot find them retries the wrong tool instead. Each row is a
 * path prefix → the tool that owns it. Only rows whose directory exists are
 * reported, so this is a fact about the workdir, not a catalogue.
 */
const CLASP_STORE_ROUTES: ReadonlyArray<{ rel: string; tool: string }> = Object.freeze([
  { rel: ".clasp/improvements", tool: "self_propose / self_apply receipts by id (Evolve); the MEMORY screen shows them to the user" },
  { rel: ".clasp/runs", tool: "evidence_open on a recorded evidence ref (self_trace in Evolve Mode)" },
  { rel: ".clasp/skills", tool: "skill_load by name; skill_save / skill_import to write" },
  { rel: ".clasp/plans", tool: "plan_list / plan_load" },
  { rel: ".clasp/standards", tool: "standard_list / standard_read" },
  { rel: ".clasp/cache", tool: "memory_usage for capsule exposure; otherwise operator telemetry" },
]);

/** Present CLASP-store sub-routes, derived from what actually exists. */
export function existingClaspStoreRoutes(root: string): Array<{ rel: string; tool: string }> {
  const out: Array<{ rel: string; tool: string }> = [];
  for (const row of CLASP_STORE_ROUTES) {
    try {
      if (fs.statSync(path.join(root, row.rel)).isDirectory()) out.push(row);
    } catch {
      // Absent stores are not reported.
    }
  }
  return out;
}

/** Top-level entries of `root` that ordinary discovery excludes, with their route. */
export function excludedTopLevelEntries(root: string): Array<{ rel: string; route: WorkspaceExclusionRouteHit }> {
  const out: Array<{ rel: string; route: WorkspaceExclusionRouteHit }> = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const hit = workspaceExclusionRoute(root, path.join(root, entry.name));
    if (hit) out.push({ rel: entry.name, route: hit });
  }
  return out;
}

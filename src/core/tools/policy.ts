// Tool access policy — user-chosen ceiling for what CLASP may call.
// Per-call approvals (dangerous tools) still apply on top of this ceiling.

export type ToolAccessLevel = "safe" | "standard" | "elevated" | "full";

/** Capability buckets used for policy filtering. */
export type ToolTier =
  | "read"
  | "workspace"
  | "memory"
  | "shell"
  | "network"
  | "git"
  | "custom"
  | "meta";

export interface ToolPolicy {
  /** Ceiling: safe < standard < elevated < full */
  level: ToolAccessLevel;
  /** Explicit denylist (tool names), always honored. */
  denyTools?: string[];
  /** When false, custom tools never load even at full. Default true at full only via level. */
  allowCustomTools?: boolean;
}

export const DEFAULT_TOOL_POLICY: ToolPolicy = {
  level: "elevated",
  denyTools: [],
  allowCustomTools: true,
};

const LEVEL_RANK: Record<ToolAccessLevel, number> = {
  safe: 0,
  standard: 1,
  elevated: 2,
  full: 3,
};

/** Minimum access level required for a tier. */
const TIER_MIN_LEVEL: Record<ToolTier, ToolAccessLevel> = {
  read: "safe",
  workspace: "standard",
  memory: "standard",
  shell: "elevated",
  network: "elevated",
  git: "elevated",
  custom: "full",
  meta: "full",
};

export function normalizeToolAccessLevel(raw: unknown): ToolAccessLevel {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "safe" || s === "standard" || s === "elevated" || s === "full") return s;
  return DEFAULT_TOOL_POLICY.level;
}

export function normalizeToolPolicy(raw: unknown): ToolPolicy {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_TOOL_POLICY };
  const o = raw as Record<string, unknown>;
  const deny = Array.isArray(o.denyTools)
    ? o.denyTools.map((x) => String(x).trim()).filter(Boolean)
    : [];
  return {
    level: normalizeToolAccessLevel(o.level),
    denyTools: deny,
    allowCustomTools: o.allowCustomTools === false ? false : true,
  };
}

export function levelAllows(policyLevel: ToolAccessLevel, required: ToolAccessLevel): boolean {
  return LEVEL_RANK[policyLevel] >= LEVEL_RANK[required];
}

/**
 * The access level a tier requires — `TIER_MIN_LEVEL` published as a function.
 *
 * A reader that has to compare two tiers ("is this broader than that?") must use the MAP'S OWN
 * ordering rather than invent a second scale; this is that ordering, and the one caller is
 * `tool-tiers.ts`'s derivation.
 */
export function tierRequiredLevel(tier: ToolTier): ToolAccessLevel {
  return TIER_MIN_LEVEL[tier];
}

/** How broad a tier is: the rank of the level it requires (`read` 0 < `workspace`/`memory` 1 < …). */
export function tierBroadnessRank(tier: ToolTier): number {
  return LEVEL_RANK[tierRequiredLevel(tier)];
}

export function tierAllowed(policy: ToolPolicy, tier: ToolTier): boolean {
  if ((tier === "custom" || tier === "meta") && policy.allowCustomTools === false) {
    return false;
  }
  return levelAllows(policy.level, TIER_MIN_LEVEL[tier]);
}

export function toolAllowedByPolicy(
  policy: ToolPolicy,
  name: string,
  tier: ToolTier,
): { ok: boolean; reason?: string } {
  const deny = new Set((policy.denyTools ?? []).map((n) => n.toLowerCase()));
  if (deny.has(name.toLowerCase())) {
    return { ok: false, reason: `tool "${name}" is denied in SETUP tool policy` };
  }
  if (!tierAllowed(policy, tier)) {
    return {
      ok: false,
      reason:
        `tool "${name}" requires access level ≥ ${TIER_MIN_LEVEL[tier]} ` +
        `(current: ${policy.level}). Raise TOOL ACCESS in SETUP if you intend to allow it.`,
    };
  }
  return { ok: true };
}

export function describeToolAccessLevel(level: ToolAccessLevel): string {
  switch (level) {
    case "safe":
      return "Read-only: inspect files, search, memory recall, preview. No edits or shell.";
    case "standard":
      return "Workspace: safe + write/edit files, memory, skills, standards, and criterion-linked artifact inspection.";
    case "elevated":
      return "Elevated: standard + shell, tests, network fetch/ingest, git. Risky calls still ask.";
    case "full":
      return "Full: elevated + custom tools and proposing new tools (always user-approved).";
    default:
      return "";
  }
}

export const TOOL_ACCESS_OPTIONS: Array<{ value: ToolAccessLevel; label: string }> = [
  { value: "safe", label: "safe — read / preview only" },
  { value: "standard", label: "standard — edit project files" },
  { value: "elevated", label: "elevated — shell + network + git (default)" },
  { value: "full", label: "full — custom tools + proposals" },
];

/** Built-in tool → tier. Unknown tools default to workspace (standard). */
export const BUILTIN_TOOL_TIERS: Record<string, ToolTier> = {
  read_file: "read",
  read_files: "read",
  list_files: "read",
  search_files: "read",
  open_preview: "read",
  project_info: "read",
  git_status: "git",
  git_diff: "git",
  git_log: "git",
  git_commit: "git",
  write_file: "workspace",
  edit_file: "workspace",
  create_dir: "workspace",
  delete_file: "workspace",
  todo: "workspace",
  verify_ui: "workspace",
  inspect_artifact: "workspace",
  finish: "read",
  delegate_tasks: "workspace",
  // A query-back costs provider tokens on a child the run already paid for, so it sits
  // beside delegation rather than in the read tier: a "safe" policy has no delegation to
  // ask about, and the host refuses the call when it has no child executor at all.
  ask_child: "workspace",
  scout_recon: "workspace",
  hand_to_main: "workspace",
  memory_read: "memory",
  memory_write: "memory",
  memory_propose: "memory",
  memory_update: "memory",
  memory_delete: "memory",
  memory_to_global: "memory",
  memory_scar: "memory",
  memory_promote: "memory",
  memory_field: "memory",
  memory_archive: "memory",
  memory_reconcile: "memory",
  memory_usage: "read",
  memory_map: "read",
  memory_open: "memory",
  processed_reconcile: "memory",
  processed_status: "read",
  skill_load: "memory",
  skill_save: "memory",
  skill_import: "memory",
  skill_forget: "memory",
  skill_list: "memory",
  baseline_list: "read",
  baseline_read: "read",
  standard_list: "read",
  standard_save: "workspace",
  standard_amend: "workspace",
  standard_delete: "workspace",
  run_command: "shell",
  run_tests: "shell",
  fetch_url: "network",
  web_search: "network",
  research_brief: "network",
  research_walk: "network",
  browse_page: "network",
  research_page: "network",
  research_source_propose: "network",
  research_source_list: "read",
  research_source_set_status: "memory",
  research_capsule_write: "memory",
  research_capsule_set_status: "memory",
  research_query: "read",
  ingest: "network",
  ingest_note: "memory",
  tool_propose: "meta",
  tool_list_custom: "meta",
  mcp_propose: "meta",
  mcp_list: "read",
  plan_write: "read",
  plan_list: "read",
  plan_load: "read",
  suggest_plan_mode: "read",
  instatic_status: "read",
  instatic_install: "shell",
  instatic_start: "shell",
  instatic_stop: "shell",
  instatic_open: "read",
  // Evolve Mode. Introspection is read-only; self_apply/self_build each require
  // their own explicit human approval and are never satisfied by Full Access.
  self_inspect: "read",
  self_read: "read",
  self_search: "read",
  self_trace: "read",
  self_validate: "read",
  self_diagnose: "read",
  self_propose: "read",
  repo_inspect: "read",
  repo_modes: "read",
  repo_absorb: "shell",
  gate_propose: "read",
  gate_validate: "read",
  self_apply: "shell",
  self_build: "shell",
  gate_activate: "read",
  gate_deactivate: "read",
};

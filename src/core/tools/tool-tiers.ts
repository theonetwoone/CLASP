// THE DECLARED ACCESS TIER — a tool's own authority, read as the tier the policy gate uses.
//
// WHY THIS EXISTS
//
// The access tier — what decides whether a tool may be served and dispatched at the run's policy level
// — was `BUILTIN_TOOL_TIERS[name] ?? "workspace"`: a name map with a default. A tool whose own
// registration says it only reads resolved to `workspace` (the tier that requires "standard" access)
// for no reason but the omission. MEASURED in this tree, over the composition's own registrations
// (102 tools, before this change):
//
//     name                     declared authority               resolved
//     find_references          read                             workspace   <- broadening
//     run_notes                read                             workspace   <- broadening
//     memory_list              read + persistent-memory         workspace
//     capsule_ingest_status    read + persistent-memory         workspace
//     capsule_ingest_cancel    read + persistent-memory         workspace
//     capsule_repair           persistent-memory                workspace
//
// ONE PREMISE CORRECTION, MEASURED RATHER THAN ASSUMED: `verify_states` — the tool this round was
// briefed about — is NOT one of those rows. It is absent from the name map, but it declares
// `tier: "read"` on its own definition (`verify-states.ts`), and `resolveTier` has always honoured a
// declared tier FIRST, so it already resolved to `read` before this change. The defect class is real
// and the six rows above are its instances; that particular row was already fixed by its own
// declaration. The check module asserts this row by row (`checks-tool-tiers.ts`).
//
// WHAT CHANGES: the FALLBACK, never the map. A tool the map names keeps its exact tier, byte for byte;
// a tool that declares its own `tier` keeps it; only a tool the map does not name now derives its tier
// from what it says about itself instead of silently taking `workspace`.
//
// ADDITIVE BY CONSTRUCTION, three ways:
//   · the derivation reads the SAME vocabulary the map uses (`ToolTier`), ranked by the map's own
//     minimum access levels (`tierBroadnessRank` in `policy.ts`) — there is no second scale here;
//   · the derived tier is CLAMPED to today's default: it applies only when it does not require a
//     higher access level than the tool would have had anyway. A tool that declares a capability
//     broader than `workspace` (measured: `capsule_ingest`, `read+network+persistent-memory`) keeps
//     `workspace`, so NO policy level can lose a tool it serves today — the clamp is what keeps this
//     from adding a refusal, and it is why `shell`/`network` are computed here but never applied to an
//     unnamed built-in;
//   · a tool whose declaration names no capability at all (`["approval"]` alone, or an authority set
//     this mapping does not know) keeps today's default — the `?? "workspace"` tail is still the
//     answer, and `custom_*` keeps its pre-existing family default.
//
// NOT A SECOND TAXONOMY, NOT A GATE, NO NEW REFUSAL. It reads one existing field of the tool's own
// registration and answers the question `resolveTier` was already asking. What changes is which tier a
// tool that nobody remembered to list is served under.
//
// REVERT SWITCH: `CLASP_REVERT_DECLARED_TIERS=1`, read INSIDE `unnamedToolTier` — the one production
// function `resolveTier`'s fallback goes through, never at a call site. With it set, every unnamed tool
// returns exactly what it returned before this change. It is read at RESOLUTION time, and resolution
// happens once per registration (`mountDefinition` freezes the resolved tier into the registered
// record), so the switch affects registrations that happen while it is set — a registry that already
// holds a tool keeps its tier. The check measures that fact rather than asserting around it.

import { tierBroadnessRank, type ToolTier } from "./policy";
import type { ToolAuthority } from "./registry";

/** Re-exported so a caller can hold the vocabulary without importing the registry (which imports this). */
export type { ToolAuthority, ToolTier };

export const DECLARED_TOOL_TIERS_REVERT_ENV = "CLASP_REVERT_DECLARED_TIERS";

/** True when today's default-for-unnamed-tools behaviour has been restored by the switch. */
export function isDeclaredToolTiersReverted(): boolean {
  return process.env[DECLARED_TOOL_TIERS_REVERT_ENV] === "1";
}

/** The pre-existing fallback for an unnamed built-in, named once so the switch and the derivation share it. */
export const UNNAMED_TOOL_DEFAULT_TIER: ToolTier = "workspace";

/** The pre-existing family default for `custom_*` tools (`tierAllowed` reads it for `allowCustomTools`). */
export const CUSTOM_TOOL_FAMILY_TIER: ToolTier = "custom";

/**
 * Authority -> tier, in the MAP'S OWN VOCABULARY, and nothing else.
 *
 * Every value on the right is a value `BUILTIN_TOOL_TIERS` already uses, and each one is the tier the
 * map itself gives the shipped tools that declare that authority (`read` -> the read tools,
 * `workspace-write` -> `write_file`/`edit_file`, `persistent-memory` -> `memory_read`/`skill_load`,
 * `process` -> `run_command`/`run_tests`, `network` -> `fetch_url`/`web_search`).
 *
 * `approval` maps to NOTHING on purpose: it is a GATE, not a capability. MEASURED: `self_apply`
 * declares `authority: ["approval"]` alone and the map places it in `shell`; a gate cannot imply a
 * capability tier, so it contributes no candidate. `custom`/`meta` are likewise unreachable here — they
 * are family gates (`custom_*`, MCP), decided by the tool's registration path, not by what it may do.
 */
export const AUTHORITY_TIER: Readonly<Record<ToolAuthority, ToolTier | undefined>> = {
  read: "read",
  "workspace-write": "workspace",
  "persistent-memory": "memory",
  process: "shell",
  network: "network",
  approval: undefined,
};

/**
 * The tie-break order, used ONLY when two declared authorities imply tiers of the SAME broadness
 * (`workspace-write` and `persistent-memory` both require "standard"). Fixed here so the answer does
 * not depend on the order an author happened to type their authority list in.
 */
export const AUTHORITY_PRECEDENCE: readonly ToolAuthority[] = [
  "workspace-write",
  "persistent-memory",
  "process",
  "network",
  "read",
  "approval",
];

/**
 * The tier a declared authority set implies: the broadest one it names, by the map's own ranking.
 *
 * Returns `undefined` when the declaration names no capability at all — the caller's answer is then
 * today's default, unchanged.
 */
export function tierForDeclaredAuthority(authority: Iterable<ToolAuthority>): ToolTier | undefined {
  let best: ToolTier | undefined;
  let bestRank = -1;
  let bestOrder = Number.MAX_SAFE_INTEGER;
  for (const value of authority) {
    const tier = AUTHORITY_TIER[value];
    if (!tier) continue;
    const rank = tierBroadnessRank(tier);
    const order = AUTHORITY_PRECEDENCE.indexOf(value);
    if (rank > bestRank || (rank === bestRank && order < bestOrder)) {
      best = tier;
      bestRank = rank;
      bestOrder = order;
    }
  }
  return best;
}

/**
 * True when applying `tier` would demand MORE access than `todayTier` — the one case the derivation
 * must not act on. `read` and `workspace` are the same broadness as themselves; `memory` is the same
 * broadness as `workspace`, which is why the memory rows above move without changing anything a policy
 * level allows.
 */
export function declaredTierWouldBroaden(tier: ToolTier, todayTier: ToolTier): boolean {
  return tierBroadnessRank(tier) > tierBroadnessRank(todayTier);
}

/**
 * THE FALLBACK for a tool the explicit map does not name — the single production choke point, so the
 * switch is read in one place and no call site has to know about it.
 *
 * `authority` is what the tool says it may do: its own `authority` declaration when it made one, and
 * the authority the registry derives from its own registration fields (`toolsets`, `mutates`,
 * `dangerous`) when it did not. It is never empty for a registered tool, which is why the "declares
 * nothing" arm below is about a declaration that names no CAPABILITY rather than an empty set.
 */
export function unnamedToolTier(name: string, authority: Iterable<ToolAuthority>): ToolTier {
  const familyTier = String(name || "").startsWith("custom_")
    ? CUSTOM_TOOL_FAMILY_TIER
    : UNNAMED_TOOL_DEFAULT_TIER;
  if (isDeclaredToolTiersReverted()) return familyTier;
  // A `custom_*` tool is a POLICY family, not a capability statement: `tierAllowed` reads this tier to
  // honour `allowCustomTools`, so deriving past it would let a safe/standard policy serve user-authored
  // tools. That family rule is pre-existing and deliberately unchanged here; a custom tool can still
  // declare its own `tier`, which wins ahead of this function.
  if (familyTier === CUSTOM_TOOL_FAMILY_TIER) return familyTier;
  const derived = tierForDeclaredAuthority(authority);
  if (!derived) return familyTier;
  if (declaredTierWouldBroaden(derived, familyTier)) return familyTier;
  return derived;
}

// Model reliability diagnostics. The loop records content-free transport/tool
// counters per provider+model id, but those historical counters must not alter
// the semantic context depth of a later task. Per-run modelDose remains an
// explicit user control; automatic runs use the stable standard composition.

import * as fs from "fs";
import * as path from "path";
import { ModelDose } from "../memory/field";
import { ClaspConfig } from "../config";
import { claspHome } from "../paths";

export interface ModelProfile {
  toolCalls: number;
  parseFailures: number;
  toolFailures: number;
  runs: number;
  /** Runs that finished with zero tool failures. */
  wins: number;
}

export interface RunStats {
  toolCalls: number;
  parseFailures: number;
  toolFailures: number;
  /** Finished with zero tool failures. */
  clean: boolean;
}

function emptyProfile(): ModelProfile {
  return { toolCalls: 0, parseFailures: 0, toolFailures: 0, runs: 0, wins: 0 };
}

function profilesFile(): string {
  return path.join(claspHome(), "model-profiles.json");
}

/** Stable profile key: provider + model id. */
export function profileKey(config: ClaspConfig): string {
  return `${config.provider.provider}/${config.provider.model}`;
}

export function loadProfiles(): Record<string, ModelProfile> {
  try {
    const raw = JSON.parse(fs.readFileSync(profilesFile(), "utf8")) as {
      profiles?: Record<string, Partial<ModelProfile>>;
    };
    const out: Record<string, ModelProfile> = {};
    for (const [key, p] of Object.entries(raw.profiles ?? {})) {
      out[key] = { ...emptyProfile(), ...p };
    }
    return out;
  } catch {
    return {}; // Missing or malformed — cold start everywhere.
  }
}

export function getProfile(key: string): ModelProfile {
  return loadProfiles()[key] ?? emptyProfile();
}

/** Fold one run's counters into the profile and persist (atomic tmp+rename).
 *  Returns the updated profile. Never throws into the loop. */
export function recordRun(key: string, stats: RunStats): ModelProfile {
  const profiles = loadProfiles();
  const profile = profiles[key] ?? emptyProfile();
  profile.toolCalls += stats.toolCalls;
  profile.parseFailures += stats.parseFailures;
  profile.toolFailures += stats.toolFailures;
  profile.runs += 1;
  if (stats.clean) profile.wins += 1;
  profiles[key] = profile;
  try {
    const file = profilesFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, profiles }, null, 2));
    fs.renameSync(tmp, file);
  } catch {
    // Profile persistence is additive — never fatal.
  }
  return profile;
}

/**
 * The composition an AUTOMATIC run uses, given its model's history. Always `standard`, and that is
 * the contract, not an unfinished implementation.
 *
 * This was recorded in the gap register as DRIFTED ("`doseFor` inert — the per-model profile the
 * loop writes is never read"). It is not drift: the invariant is asserted in `contract-check`
 * ("old clean sessions must not silently shallow a new task's context") and the older shape was a
 * real failure — a long clean streak would quietly narrow a NEW task's context, and a bad streak
 * would quietly widen it, both from counters that describe transport reliability rather than this
 * task's needs. The profile is still written and still readable for diagnostics.
 *
 * The name now says what the function is. The parameter is unused BY DESIGN; a caller that wants a
 * different depth passes the explicit per-run `modelDose` control, which is the documented route.
 *
 * Do not "wire this up" without changing that contract and its check first.
 */
export function doseForAutomaticRun(_profile: ModelProfile): ModelDose {
  return "standard";
}

/** @deprecated Prefer `doseForAutomaticRun`: this name implied a profile-derived decision. */
export const doseFor = doseForAutomaticRun;

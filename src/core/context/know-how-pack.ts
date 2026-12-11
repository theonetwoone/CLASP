/**
 * KNOW-HOW PACK — the SHIPPED, read-only, cross-domain layer that rides on top of the memory
 * plane (mirrors `context/skills.ts` for roots and precedence, and `memory/` for the entry shape).
 *
 * WHAT THIS IS FOR
 * ----------------
 * A skill is a folder in a user's state directory; a capsule is a row in a store that only serves
 * what a human approved. Both are the wrong place for a general rule an agent needs BEFORE it
 * knows to look — "a refactor is only proven by the same check, green before and after", "a search
 * snippet drops the negation", "0 and \"\" are valid results, so a truthiness test collapses the
 * empty case into the error case". Those carry no file path, no library and no version, so they
 * cannot live under a project and cannot be found by opening the right file. They ship WITH the
 * harness, they are matched against the task, and the harness injects the nudge — the model never
 * has to choose between asking for guidance and just doing the work.
 *
 * WHY A PACK AND NOT MORE CAPSULES
 * --------------------------------
 * `assets/skills/` already proves the shape: a shipped root is scanned, never written to, never
 * archived, and shadowed by a project or global entry of the same id. The capsule store is
 * MUTABLE and human-gated, so a rule that must exist on a fresh install cannot depend on a row
 * somebody approved. The pack is three-root, first-wins, READ-ONLY at the shipped root, and its
 * promotion path (`promotionDraft`) can only ever describe a PENDING row — nothing in this module
 * approves anything into the user's store.
 *
 * AN ENTRY IS A CAPSULE, NOT A NOTE
 * ---------------------------------
 * The four hot bands of `memory/bands.ts` are the entry's layers, and the whole point of the pack
 * is that depth is RECEIVER-RELATIVE (Storage & Trigger §3, implemented in `bandsForReceiver`): a
 * strong receiver reconstructs from B0 cue + B1 grasp, so the whole nudge it needs is the notch; a
 * weak receiver gets B2 enact and selected B3/E branches because it needs explicit structure. That
 * is why every entry declares `receivers` (which band is worth serving to which tier) beside
 * `tier`, and why the router's top layer is one line while the expansion serves the bands.
 *
 * The `exact` plane is typed, like `memory/exact.ts`: `threshold`, `quote`, `constant`,
 * `calibration`, `uncertainty`. Two rules are enforced here for the reason the capsule rules
 * exist — `isLazyPathOnlyExact` refuses a plane that is only a pointer, and `stripLocalPaths`
 * refuses a local path — so an entry whose E plane is slogans (`exact_anchor_is_slogan`) or a
 * local path (`local_path_forbidden`) is REJECTED with that reason rather than shipped.
 *
 * TOLERANCE IS THE CONTRACT. Every read is guarded, a broken JSON file is a WARNING with a reason,
 * an entry with no usable id is skipped by name, and no call here throws for a malformed pack.
 * `validateKnowHowEntries` returns the reasons; the loader never invents an error.
 */

import * as fs from "fs";
import * as path from "path";
import { claspHome } from "../paths";

export type KnowHowLocation = "project" | "global" | "builtin";

export interface KnowHowRoot {
  location: KnowHowLocation;
  dir: string;
  /** Shipped source: read as often as you like, never written to, never archived. */
  readOnly?: boolean;
}

/** The domains the shipped pack covers. An entry may only declare one of these. */
export const KNOW_HOW_DOMAINS = [
  "coding-craft",
  "debugging-discipline",
  "research-rigor",
  "output-quality",
  "honest-verification",
] as const;
export type KnowHowDomain = (typeof KNOW_HOW_DOMAINS)[number];

/** The whole nudge a frontier model needs. Hard cap, asserted on the shipped pack. */
export const NOTCH_CHAR_CAP = 120;

/** Definitions, not procedures: a "step" of six words is a slogan with a number on it. */
export const ENACT_MIN_STEPS = 3;
export const ENACT_MIN_STEP_CHARS = 20;

/**
 * The bands an entry can serve, cheapest first — the same four hot bands a capsule serves
 * (`memory/bands.ts`), with the entry's own name for the third: `notch` is the B0 line a strong
 * receiver gets, `grasp` B1, `enact` B2, `exact` the E plane. A weak receiver gets the lot.
 */
export const KNOW_HOW_TIERS = ["notch", "grasp", "enact", "exact"] as const;
export type KnowHowTier = (typeof KNOW_HOW_TIERS)[number];

/** Which band an entry's depth belongs to, in capsule vocabulary, for receipts and projection. */
export const TIER_BAND: Record<KnowHowTier, "B0" | "B1" | "B2" | "E"> = {
  notch: "B0",
  grasp: "B1",
  enact: "B2",
  exact: "E",
};

/** Receiver classes, matching `ReceiverTier` in `memory/bands.ts`. */
export const KNOW_HOW_RECEIVERS = ["strong", "standard", "weak"] as const;
export type KnowHowReceiver = (typeof KNOW_HOW_RECEIVERS)[number];

/** Which band is worth serving to which receiver class. Mirrors `bandsForReceiver`, per entry. */
export interface KnowHowReceiverPlan {
  band: "B0" | "B1" | "B2" | "B3" | "E";
  tier: KnowHowReceiver;
  note: string;
}

/** The capsule E plane's atom vocabulary, narrowed to what a general rule can pin. */
export const KNOW_HOW_ATOM_KINDS = [
  "threshold",
  "quote",
  "constant",
  "calibration",
  "uncertainty",
] as const;
export type KnowHowAtomKind = (typeof KNOW_HOW_ATOM_KINDS)[number];

export interface KnowHowAtom {
  kind: KnowHowAtomKind;
  /** The verbatim, checkable content — a number with a unit, a quoted rule, a named constant. */
  value: string;
}

/** The capsule band-relation vocabulary (`reconstruction.ts`, `source-map-ledger.ts`). */
export const KNOW_HOW_RELATIONS = [
  "activates",
  "explains",
  "executes",
  "recovers",
  "grounds",
  "constrains",
] as const;
export type KnowHowRelation = (typeof KNOW_HOW_RELATIONS)[number];

export interface KnowHowLink {
  id: string;
  relation: KnowHowRelation;
  /** What the branch is FOR — the reason a reader follows it. Required: a bare id is not a branch. */
  statement: string;
}

export interface KnowHowCue {
  /** Quoted `"..."` entries are EXACT phrases; unquoted entries are single tokens. */
  triggers: string[];
  /** Quoted/multi-word entries veto alone; bare words need two to veto (see the router). */
  vetoes: string[];
  /** Prose statement of when the entry applies, and — explicitly — when it does not. */
  when: string;
}

export interface KnowHowEntry {
  id: string;
  domain: KnowHowDomain;
  /** Family hint (`capsuleHint` in the capsule shape): entries that belong to one domain family. */
  capsuleHint: string;
  title: string;
  cue: KnowHowCue;
  grasp: string;
  enact: string[];
  exact: KnowHowAtom[];
  links: KnowHowLink[];
  receivers: KnowHowReceiverPlan[];
  notch: string;
  tier: KnowHowTier[];
  /** Which file under which root it came from — the receipt, not a guess. */
  source: string;
  location: KnowHowLocation;
}

export type KnowHowRejectCode =
  | "not_an_object"
  | "id_missing"
  | "id_malformed"
  | "id_outside_declared_domain"
  | "no_domain"
  | "no_title"
  | "no_cue"
  | "no_trigger"
  | "cue_not_discriminative"
  | "veto_not_specific"
  | "no_grasp"
  | "skill_no_enact"
  | "exact_missing"
  | "exact_anchor_is_slogan"
  | "local_path_forbidden"
  | "link_unknown"
  | "link_untyped"
  | "notch_too_long"
  | "no_tier"
  | "duplicate_id";

export interface KnowHowRejected {
  /** `<file>#<index>` — the entry is always locatable, even when it has no id. */
  ref: string;
  id?: string;
  reasons: KnowHowRejectCode[];
}

export interface KnowHowLoadReport {
  roots: KnowHowRoot[];
  /** Absolute path of every file read (sorted), including files that failed to parse. */
  files: string[];
  entries: KnowHowEntry[];
  rejected: KnowHowRejected[];
  /** Non-fatal: unreadable dir, malformed JSON, a pack whose shape is not the expected one. */
  warnings: string[];
}

/** Reasons a candidate did not activate, on the ROUTER's terms (see know-how-router.ts). */
export type KnowHowSkipReason =
  | "no_trigger_fired"
  | "vetoed_by_non_trigger"
  | "below_threshold"
  | "over_entry_cap"
  | "over_char_cap"
  | "router_reverted";

/**
 * WHICH LANE SELECTED THE TOP LAYER. `per-band-vectors` means the embedding lane ran and its ranks
 * were fused with the lexical ones; `lexical-fallback` means it did NOT run and this receipt says
 * which of the reasons stopped it.
 *
 * The vocabulary lives HERE, on the result shape, because ADDING A LANE MUST NOT CHANGE THE SHAPE
 * the compiler and the tool already read: `lines` / `matched` / `reason` / `chars` / `tokens` keep
 * their meaning, and `KnowHowRouterReceipt.vector` is OPTIONAL, so the lexical router's own receipt
 * is byte-identical to what it was before a second lane existed.
 */
export type KnowHowVectorLaneState = "per-band-vectors" | "lexical-fallback";

/** Closed set of reasons the vector lane did not run. Named, never inferred from an absence. */
export type KnowHowVectorFallbackReason =
  | "no-provider"
  | "provider-unhealthy"
  | "provider-error"
  | "task-has-no-words"
  | "reverted-by-switch"
  /**
   * The lane could not MEASURE its own floor for this provider, so it refused to run.
   *
   * Added after a measured calibration: the same paraphrase scores 0.139 on the deterministic
   * double and 0.827 on the real configured provider, while unrelated asks score 0.065 and
   * 0.569-0.637 respectively. A constant floor cannot sit between both scales, so the lane
   * calibrates per provider fingerprint and refuses rather than guessing when it cannot.
   */
  | "uncalibrated";

/** The embedding lane's own numbers for ONE routing decision. Additive; absent on the lexical path. */
export interface KnowHowVectorReceipt {
  lane: KnowHowVectorLaneState;
  providerId: string;
  fingerprint: string;
  planes: string[];
  /**
   * Query embeddings requested — ONE PER DECISION, plus one for the fingerprint's first calibration
   * (which embeds every probe and anchor in a single call). It was one per PLANE until the plane was
   * measured to change nothing: `managed-embedding.ts` passes only `role` to the Gemini path and a
   * `user` metadata label to OpenAI's, so five calls carried one vector five times.
   */
  queryCalls: number;
  queryTexts: number;
  /** Entry vectors requested: calls, and texts inside them (0 when every vector was reused). */
  documentCalls: number;
  documentTexts: number;
  vectorsEmbedded: number;
  vectorsReused: number;
  /** Present only when the lane did not run. */
  fallbackReason?: KnowHowVectorFallbackReason;
  /**
   * THE FLOOR THE LANE ACTUALLY USED, and where it came from. A floor is only meaningful beside the
   * scores it judged, and it is CALIBRATED per provider fingerprint: `probeCeiling` is the highest
   * score any shipped NOISE probe reached against any entry of any plane, `anchorFloor` is the
   * lowest score a shipped POSITIVE anchor reached against the entry it is supposed to mean, and the
   * floor is the midpoint between them (never below `KNOW_HOW_VECTOR_FLOOR`). When the two sides do
   * not separate the lane refuses with `uncalibrated` instead of picking a number.
   */
  floorBasis?: {
    probeCeiling: number;
    anchorFloor: number;
    probes: number;
    anchors: number;
    fingerprint: string;
  };
  /** Present when a lane that tried to run threw. `laneErrorKind` tags it for a report. */
  laneError?: string;
  laneErrorKind?: string;
  /** Cost of resolving the managed provider, and whether that cost was a memo hit. */
  providerResolveMs?: number;
  providerResolveCached?: boolean;
}

export interface KnowHowRouterReceipt {
  score: number;
  matched: string[];
  /** Terms that fired from the task text itself (not from the working set). */
  taskTerms: string[];
  /** Terms that fired only through a working-set term. */
  workingSetTerms: string[];
  vetoes: string[];
  excluded: Array<{ id: string; reason: KnowHowSkipReason; detail?: string }>;
  /**
   * ADDITIVE, and set only by the selection ladder (`context/know-how-vectors.ts`): which lane
   * chose this top layer and what it cost. Absent on the pure lexical path — a reader that does not
   * know about the lane reads exactly the receipt it read before.
   */
  vector?: KnowHowVectorReceipt;
}

export interface KnowHowRouterResult {
  /** One line per matched entry: `<id> — <notch>`. Empty on a zero match — and then `reason` says why. */
  lines: string[];
  /** Ids that made the top layer, in render order. */
  matched: string[];
  /** ALWAYS present: what fired, or why nothing did. A zero match returns a reason, not silence. */
  reason: string;
  chars: number;
  tokens: number;
  receipt: KnowHowRouterReceipt;
}

/**
 * The shipped know-how directory (`assets/know-how`). Resolved exactly the way
 * `builtinSkillsDir()` resolves `assets/skills`: `CLASP_BUILTIN_KNOW_HOW` override first, then
 * `__dirname`-relative (from `dist/core/context` that is the repo/app root, which is where the
 * electron-builder `assets/**` entry lands), then `process.cwd()`.
 */
export function builtinKnowHowDir(): string {
  const override = (process.env.CLASP_BUILTIN_KNOW_HOW || "").trim();
  if (override) return path.resolve(override);
  const candidates = [
    path.join(__dirname, "..", "..", "..", "assets", "know-how"),
    path.join(process.cwd(), "assets", "know-how"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

/** True when `dir` is the read-only shipped know-how root. */
export function isBuiltinKnowHowDir(dir: string): boolean {
  if (!dir) return false;
  return path.resolve(dir) === path.resolve(builtinKnowHowDir());
}

/**
 * The roots to scan: project first, then global, then the shipped pack, so the first root holding
 * an id shadows the later ones. `root` is the PROJECT root (the same argument `skillRoots` takes),
 * NOT the asset directory — the asset directory arrives through `CLASP_BUILTIN_KNOW_HOW`.
 */
export function knowHowRoots(projectRoot?: string): KnowHowRoot[] {
  const roots: KnowHowRoot[] = [];
  if (projectRoot) {
    roots.push({ location: "project", dir: path.join(projectRoot, ".clasp", "know-how") });
  }
  roots.push({ location: "global", dir: path.join(claspHome(), "know-how") });
  roots.push({ location: "builtin", dir: builtinKnowHowDir(), readOnly: true });
  return roots;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => asString(item)).filter(Boolean);
}

/**
 * Quoted units are exact strings; UNQUOTED units are single tokens. Used by both the cue parser
 * and the router, so the two can never disagree about what a trigger is.
 *
 * The flag says what the ENTRY declared, and the router is where it acquires meaning:
 *   `phrase` — matches only as a literal sequence (multi-word, or quoted AND multi-word)
 *   `token`  — matches one folded token, so `"report"` and `report` both stand for the token
 *   `quoted` — the entry wrote it in quotes, which is what a NON-TRIGGER needs to veto alone
 *
 * MEASURED (the bug this shape fixed): a quoted SINGLE word was classified as a phrase, so the
 * cue `"report"` in the output-quality entry scored 3 against the file path `src/report.ts` — the
 * same "fires on a file extension" defect the path discount exists to prevent, arriving through
 * the quoting instead of through the tokens.
 */
export function cueUnits(
  units: readonly string[],
): Array<{ text: string; phrase: boolean; token: boolean; quoted: boolean }> {
  const out: Array<{ text: string; phrase: boolean; token: boolean; quoted: boolean }> = [];
  for (const unit of units) {
    const raw = String(unit || "").trim();
    if (!raw) continue;
    const quoted = /^"(.*)"$/.exec(raw);
    const text = (quoted ? quoted[1] : raw).trim().toLowerCase();
    if (!text) continue;
    const multiWord = /[\s/]/.test(text);
    out.push({
      text,
      phrase: quoted !== null ? multiWord : multiWord,
      token: !multiWord,
      quoted: quoted !== null,
    });
  }
  return out;
}

/**
 * A local disk path in an E plane is forbidden for the same reason `memory/exact.ts` forbids it:
 * the file may be deleted, and a path invites a lazy reopen instead of the knowledge itself.
 */
export function isLocalPathLocator(value: string): boolean {
  const text = String(value || "").trim();
  if (!text) return false;
  if (/^https?:\/\//i.test(text) || /^evidence:\/\//i.test(text)) return false;
  // The path may sit INSIDE a sentence ("Thresholds live at C:\notes\x.md"), so every pattern is
  // anchored on a boundary rather than on the start of the string. MEASURED: the start-anchored
  // version let exactly that sentence through and the validation matrix caught it.
  if (/(^|[\s("'`])[A-Za-z]:[\\/]/.test(text)) return true; // C:\… or C:/…
  if (/(^|[\s("'`])\\\\/.test(text)) return true; // UNC
  if (/(^|[\s("'`])~[\\/]/.test(text)) return true; // ~/…
  if (/(^|[\s("'`])\.{1,2}[\\/][\w.-]/.test(text)) return true; // ./x or ../x
  if (/(^|[\s("'`])\/(usr|home|etc|var|opt|tmp|mnt|media)\//.test(text)) return true;
  return false;
}

/** True when `text` carries a checkable anchor: a number with a unit, a quoted rule, a version, a
 *  path, or a named constant. An E line without one is a slogan wearing the anchor's name. */
export function hasCheckableAnchor(text: string): boolean {
  const value = String(text || "");
  if (!value.trim()) return false;
  if (/\d/.test(value)) return true;
  if (/[`"“”][^`"“”]{3,}[`"“”]/.test(value)) return true;
  if (/\b(ms|s|px|rem|em|%|chars?|chars\/4|bytes?|dpi|fps|hz|kb|mb|gb|mib|kib)\b/i.test(value)) {
    return true;
  }
  if (/\b[A-Z][A-Z0-9_]{3,}\b/.test(value)) return true; // WCAG, HTTP_404, R0_, DEFAULT_
  return false;
}

/**
 * The reasons an entry is refused, as a CLOSED SET so a report can be diffed. An entry with any
 * fatal reason is not loaded; every reason is reported with the entry it names.
 *
 * This is NOT the harness's capsule quality gate (`assessCapsuleQuality`) and deliberately does
 * not reuse it: that gate raises RECOVERABILITY errors for depth the store would still ACCEPT, and
 * a shipped pack is not the store. Two checks ARE the capsule rules carried over verbatim —
 * `local_path_forbidden` (`stripLocalPaths`) and `exact_anchor_is_slogan` (the shipped form of
 * `isLazyPathOnlyExact`) — because a shipped entry that the store would refuse on those grounds
 * should never have shipped.
 */
export function validateKnowHowEntries(
  entries: ReadonlyArray<Partial<KnowHowEntry> & { id?: string }>,
  opts?: { knownIds?: readonly string[]; requireTriggerVetoes?: boolean },
): KnowHowRejected[] {
  const known = new Set((opts?.knownIds || []).map((id) => String(id || "").trim()).filter(Boolean));
  const requireVetoes = opts?.requireTriggerVetoes !== false;
  const seen = new Set<string>();
  const rejected: KnowHowRejected[] = [];

  entries.forEach((entry, index) => {
    const raw = (entry || {}) as Partial<KnowHowEntry>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      rejected.push({ ref: `#${index}`, reasons: ["not_an_object"] });
      return;
    }
    const reasons: KnowHowRejectCode[] = [];
    const id = asString(raw.id);
    const ref = id || `#${index}`;

    const domain = asString(raw.domain);
    if (!id) reasons.push("id_missing");
    else {
      const parts = id.split(".");
      if (
        parts.length !== 3 ||
        parts[0] !== "knowhow" ||
        !parts[1] ||
        !parts[2] ||
        !/^[a-z0-9-]+$/.test(parts[2])
      ) {
        reasons.push("id_malformed");
      } else if (domain && parts[1] !== domain) {
        reasons.push("id_outside_declared_domain");
      }
      if (seen.has(id)) reasons.push("duplicate_id");
      seen.add(id);
    }
    if (!domain || !(KNOW_HOW_DOMAINS as readonly string[]).includes(domain)) reasons.push("no_domain");
    if (!asString(raw.title)) reasons.push("no_title");

    const cue = raw.cue as KnowHowCue | undefined;
    const triggers = asStringArray(cue?.triggers);
    const vetoes = asStringArray(cue?.vetoes);
    if (!cue || typeof cue !== "object" || !asString(cue.when)) reasons.push("no_cue");
    if (!triggers.length) reasons.push("no_trigger");
    // Discriminative or it does not ship: a cue with no non-trigger fires on everything.
    if (requireVetoes && !vetoes.length) reasons.push("cue_not_discriminative");
    // A veto that is one bare word ("function") is not a non-trigger, it is a second trigger.
    if (vetoes.length && vetoes.some((unit) => !cueUnits([unit])[0]?.quoted)) {
      reasons.push("veto_not_specific");
    }

    if (!asString(raw.grasp)) reasons.push("no_grasp");

    const enact = asStringArray(raw.enact);
    const thinSteps = enact.filter((step) => step.length < ENACT_MIN_STEP_CHARS);
    if (enact.length < ENACT_MIN_STEPS || thinSteps.length) reasons.push("skill_no_enact");

    const atoms = Array.isArray(raw.exact) ? raw.exact : [];
    const values = atoms.map((atom) => asString((atom as KnowHowAtom)?.value)).filter(Boolean);
    if (!values.length) reasons.push("exact_missing");
    else if (values.some((line) => isLocalPathLocator(line))) {
      // Checked BEFORE the anchor shape: a bare local path like `C:\notes.md` carries no digit
      // and no unit, so the slogan test would report the wrong reason for it — and the reason a
      // rejection names is the whole point of the report.
      reasons.push("local_path_forbidden");
    } else if (values.every((line) => !hasCheckableAnchor(line))) {
      // The anchors a lazy capsule lacks — `isLazyPathOnlyExact` refuses the capsule form of this.
      reasons.push("exact_anchor_is_slogan");
    }

    const links = Array.isArray(raw.links) ? raw.links : [];
    const linkIds = links.map((link) => asString((link as KnowHowLink)?.id)).filter(Boolean);
    if (known.size && linkIds.some((link) => !known.has(link))) reasons.push("link_unknown");
    // A bare id is not a branch: a cross-domain link states WHAT it is for.
    if (links.some((link) => !asString((link as KnowHowLink)?.statement))) reasons.push("link_untyped");

    const notch = asString(raw.notch);
    if (notch.length > NOTCH_CHAR_CAP) reasons.push("notch_too_long");

    const tier = asStringArray(raw.tier).filter((value): value is KnowHowTier =>
      (KNOW_HOW_TIERS as readonly string[]).includes(value),
    );
    if (!tier.length) reasons.push("no_tier");

    if (reasons.length) rejected.push({ ref, ...(id ? { id } : {}), reasons });
  });

  return rejected;
}

function normalizeAtoms(raw: unknown): KnowHowAtom[] {
  if (!Array.isArray(raw)) return [];
  const out: KnowHowAtom[] = [];
  for (const item of raw) {
    const value = asString((item as KnowHowAtom)?.value);
    if (!value) continue;
    const kind = asString((item as KnowHowAtom)?.kind) as KnowHowAtomKind;
    out.push({
      kind: (KNOW_HOW_ATOM_KINDS as readonly string[]).includes(kind) ? kind : "constant",
      value,
    });
  }
  return out;
}

function normalizeLinks(raw: unknown): KnowHowLink[] {
  if (!Array.isArray(raw)) return [];
  const out: KnowHowLink[] = [];
  for (const item of raw) {
    // Both shapes load: a bare id (relation unstated) and the typed form. The typed form is what
    // the shipped pack uses and what `link_untyped` requires of it.
    const id = asString(typeof item === "string" ? item : (item as KnowHowLink)?.id);
    if (!id) continue;
    const relation = asString((item as KnowHowLink)?.relation) as KnowHowRelation;
    out.push({
      id,
      relation: (KNOW_HOW_RELATIONS as readonly string[]).includes(relation) ? relation : "explains",
      statement: asString((item as KnowHowLink)?.statement),
    });
  }
  return out;
}

function normalizeReceivers(raw: unknown): KnowHowReceiverPlan[] {
  if (!Array.isArray(raw)) return [];
  const out: KnowHowReceiverPlan[] = [];
  for (const item of raw) {
    const band = asString((item as KnowHowReceiverPlan)?.band).toUpperCase() as KnowHowReceiverPlan["band"];
    const tier = asString((item as KnowHowReceiverPlan)?.tier) as KnowHowReceiver;
    if (!["B0", "B1", "B2", "B3", "E"].includes(band)) continue;
    if (!(KNOW_HOW_RECEIVERS as readonly string[]).includes(tier)) continue;
    out.push({ band, tier, note: asString((item as KnowHowReceiverPlan)?.note) });
  }
  return out;
}

interface ParsedFile {
  file: string;
  declarations: Array<Partial<KnowHowEntry>>;
}

/** Read every `*.json` in one directory. Never throws: an unreadable directory is a warning. */
function readJsonEntries(dir: string): { parsed: ParsedFile[]; warnings: string[] } {
  const warnings: string[] = [];
  const parsed: ParsedFile[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => name.toLowerCase().endsWith(".json")).sort();
  } catch {
    return { parsed, warnings }; // No pack dir at this root — fine, exactly like skills.
  }
  for (const name of names) {
    const file = path.join(dir, name);
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      warnings.push(`${file}: unreadable (${error instanceof Error ? error.message : String(error)})`);
      continue;
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (error) {
      warnings.push(`${file}: malformed JSON (${error instanceof Error ? error.message : String(error)})`);
      continue;
    }
    const holder = Array.isArray(data)
      ? { entries: data }
      : data && typeof data === "object"
        ? (data as { entries?: unknown })
        : null;
    if (!holder || !Array.isArray(holder.entries)) {
      warnings.push(`${file}: no \`entries\` array — not a know-how pack, ignored`);
      continue;
    }
    const declarations: Array<Partial<KnowHowEntry>> = [];
    holder.entries.forEach((candidate, index) => {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
        warnings.push(`${file}#${index}: entry is not an object, ignored`);
        return;
      }
      const row = candidate as Record<string, unknown>;
      const cue = (row.cue && typeof row.cue === "object" ? row.cue : {}) as Record<string, unknown>;
      declarations.push({
        id: asString(row.id),
        domain: asString(row.domain) as KnowHowDomain,
        capsuleHint: asString(row.capsuleHint),
        title: asString(row.title),
        cue: {
          triggers: asStringArray(cue.triggers),
          vetoes: asStringArray(cue.vetoes),
          when: asString(cue.when),
        },
        grasp: asString(row.grasp),
        enact: asStringArray(row.enact),
        exact: normalizeAtoms(row.exact),
        links: normalizeLinks(row.links),
        receivers: normalizeReceivers(row.receivers),
        notch: asString(row.notch),
        tier: asStringArray(row.tier) as KnowHowTier[],
      });
    });
    parsed.push({ file, declarations });
  }
  return { parsed, warnings };
}

/**
 * Load the pack across roots, FIRST ROOT WINS ON ID (project > global > built-in), and validate
 * every declaration. Never throws.
 */
export function loadKnowHowPack(opts?: {
  projectRoot?: string;
  roots?: KnowHowRoot[];
  requireTriggerVetoes?: boolean;
}): KnowHowLoadReport {
  const roots = opts?.roots ?? knowHowRoots(opts?.projectRoot);
  const files: string[] = [];
  const warnings: string[] = [];
  const winners = new Map<string, KnowHowEntry>();
  const shadowed: Array<{ id: string; file: string }> = [];
  const declarations: Array<{
    entry: Partial<KnowHowEntry>;
    file: string;
    location: KnowHowLocation;
    index: number;
  }> = [];

  for (const root of roots) {
    const { parsed, warnings: readWarnings } = readJsonEntries(root.dir);
    warnings.push(...readWarnings);
    for (const row of parsed) {
      files.push(row.file);
      row.declarations.forEach((entry, index) => {
        declarations.push({ entry, file: row.file, location: root.location, index });
      });
    }
  }

  // One pass for the id universe, so a link resolves against the WHOLE pack — a cross-domain
  // branch points into another file by design.
  const knownIds = new Set<string>();
  for (const row of declarations) {
    const id = asString(row.entry.id);
    if (id) knownIds.add(id);
  }

  const rejected: KnowHowRejected[] = [];
  for (const row of declarations) {
    const id = asString(row.entry.id);
    const [verdict] = validateKnowHowEntries([row.entry], {
      knownIds: [...knownIds],
      requireTriggerVetoes: opts?.requireTriggerVetoes,
    });
    if (verdict) {
      rejected.push({ ref: `${row.file}#${row.index}`, ...(id ? { id } : {}), reasons: verdict.reasons });
      continue;
    }
    if (winners.has(id)) {
      // First root wins. Say so rather than dropping the row quietly.
      rejected.push({ ref: `${row.file}#${row.index}`, id, reasons: ["duplicate_id"] });
      shadowed.push({ id, file: row.file });
      continue;
    }
    winners.set(id, {
      id,
      domain: row.entry.domain as KnowHowDomain,
      capsuleHint: asString(row.entry.capsuleHint) || `knowhow.${row.entry.domain}`,
      title: asString(row.entry.title),
      cue: {
        triggers: asStringArray(row.entry.cue?.triggers),
        vetoes: asStringArray(row.entry.cue?.vetoes),
        when: asString(row.entry.cue?.when),
      },
      grasp: asString(row.entry.grasp),
      enact: asStringArray(row.entry.enact),
      exact: normalizeAtoms(row.entry.exact),
      links: normalizeLinks(row.entry.links),
      receivers: normalizeReceivers(row.entry.receivers),
      notch: asString(row.entry.notch),
      tier: asStringArray(row.entry.tier).filter((value): value is KnowHowTier =>
        (KNOW_HOW_TIERS as readonly string[]).includes(value),
      ),
      source: row.file,
      location: row.location,
    });
  }
  for (const row of shadowed) {
    warnings.push(`${row.id}: shadowed by an earlier root; the copy in ${row.file} is not loaded`);
  }

  return { roots, files, entries: [...winners.values()], rejected, warnings };
}

/** Loaded entries only, sorted by id — the deterministic order every reader sees. */
export function listKnowHowEntries(opts?: {
  projectRoot?: string;
  roots?: KnowHowRoot[];
}): KnowHowEntry[] {
  return loadKnowHowPack(opts)
    .entries.slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function findKnowHowEntry(
  id: string,
  opts?: { projectRoot?: string; roots?: KnowHowRoot[] },
): KnowHowEntry | undefined {
  const wanted = String(id || "").trim();
  if (!wanted) return undefined;
  return listKnowHowEntries(opts).find((entry) => entry.id === wanted);
}

/**
 * THE PROMOTION PATH — a draft only.
 *
 * When a run learns a general rule that belongs in the shipped layer, the honest form is a PENDING
 * capsule row a human approves — never a write to `assets/know-how` (read-only) and never an
 * auto-approval. The draft is built in the store's own field vocabulary
 * (`trigger`/`essence`/`procedure`/`evidence`, `memory/capsule.ts`), with typed E atoms so the
 * capsule plane is not a lone pointer, and it writes NOTHING: the caller proposes it through the
 * existing `memory_write` path, which stores pending material and serves it only after a human
 * approves it.
 */
export function promotionDraft(
  entry: KnowHowEntry,
  opts?: { title?: string },
): {
  status: "pending";
  kind: "concept";
  title: string;
  trigger: string;
  essence: string;
  procedure: string;
  evidence: string;
  exactAtoms: KnowHowAtom[];
  capsuleHint: string;
  source: { id: string; path: string; location: KnowHowLocation };
  note: string;
} {
  return {
    status: "pending",
    kind: "concept",
    title: asString(opts?.title) || entry.title,
    trigger: `${entry.cue.when} Not when: ${entry.cue.vetoes.join("; ") || "(unstated)"}.`,
    essence: entry.grasp,
    procedure: entry.enact.map((step, index) => `${index + 1}. ${step}`).join("\n"),
    evidence: entry.exact.map((atom) => `[${atom.kind}] ${atom.value}`).join("\n"),
    exactAtoms: entry.exact.map((atom) => ({ kind: atom.kind, value: atom.value })),
    capsuleHint: entry.capsuleHint,
    source: { id: entry.id, path: entry.source, location: entry.location },
    note: "DRAFT ONLY — nothing was written or approved. A promotion lands as a pending row and steers no run until a human approves it.",
  };
}

/** Deterministic text for ONE pack file (fixtures use this shape; the shipped root is never written). */
export function packFileText(entries: ReadonlyArray<Record<string, unknown>>): string {
  return `${JSON.stringify({ schemaVersion: 1, pack: "know-how", entries }, null, 2)}\n`;
}

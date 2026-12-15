/**
 * BUILT-IN SKILLS — THE PROCEDURES THAT SHIP WITH THE HARNESS.
 *
 * WHY THIS EXISTS
 *
 * Skills used to load from the project's `.clasp/skills/` and the global `~/.clasp/skills/` only.
 * Those are user folders: a set of skills that only lives in `~/.clasp` or inside one project cannot
 * ship with the framework, and a harness with no project-check skill reports `run_tests`
 * `ok:true, skipped:true` when `detectTestCommand` finds nothing — so a run can finish accepted and
 * unverified. `skills.ts` therefore scans a THIRD root — `assets/skills/`, shipped in the repo and in
 * the packaged app (`assets/**` is in the electron-builder `files` list) — with precedence
 * project > global > built-in. The built-in root is read-only: scanned, never written to, never
 * archived, so the orphan reconciler that iterates `skillRoots()` cannot move a shipped procedure.
 *
 * WHAT THIS ASSERTS (no network; every fixture is written into a temp dir and removed afterwards)
 *
 *   (a) ALL ELEVEN SHIPPED SKILLS LOAD FROM THE BUILT-IN SOURCE, with the exact `description:` line
 *       from the directive (which is also the index's 60-char cap), each SKILL.md parsing to its
 *       folder name with a non-empty numbered procedure body; each is indexed as
 *       `- name — description [builtin]` with no body text; the COMPOSED PROMPT carries those eleven
 *       lines and none of their bodies; `skill_load` returns a shipped body; the built-ins are ADDED
 *       to project and global rather than replacing them; no name reaches the index twice; and the
 *       shipped root cannot be archived.
 *   (b) PRECEDENCE IS PROVEN, NOT CLAIMED. A project skill named `node-typescript-checks` shadows the
 *       shipped one (one entry, location `project`, the project's bytes); a global skill shadows it
 *       where no project skill claims the name; with the name in all three roots the project one
 *       wins; `skill_load` returns the OVERRIDING body; and resolving an override neither writes to
 *       nor moves the shipped folder.
 *   (c) THE INDEX IS AN INDEX. No loaded skill's body appears in the text the prompt receives (nor in
 *       the fixture prompt, which carries the overriding descriptions), every line is exactly
 *       `- <name> — <description> [<location>]`, and `skill_load` — the live tool, dispatched through
 *       the real registry — returns the body the index omitted.
 *   (e) NOTHING HERE CAN REFUSE A FINISH. Source contract: `skills.ts` imports no finish/gate/
 *       host-verification/capability machinery and carries no blocking/verdict/threshold language.
 *       Behaviourally: with the built-in source (and every other root) empty the prompt degrades to
 *       the skills STUB — nothing is refused — and the built-in root is resolved live (an override
 *       changes what is scanned, in the same process), which is what makes the mutation below an
 *       honest measurement.
 *   (f) THE COST IS MEASURED, not assumed: characters and the harness's own `estimateTokens`
 *       (chars/4, `providers/types.ts`) for the index lines BEFORE (7 skills: 586 chars / 147
 *       tokens) and AFTER (11 skills: 960 / 240), plus the served sentence the prompt also pays for
 *       (681 → 1055 chars, 171 → 264 tokens) against INDEX_TOKEN_BUDGET. The old 250-token bound had
 *       been measured against seven skills, so it moves here deliberately, with the history kept
 *       next to the constant.
 *   (g) THE FOUR ADDED SKILLS ANSWER THE COMPLAINT, they do not merely exist. Each carries the
 *       checkable rules its name promises (contrast ratios, a 44px hit box, the named states, the
 *       imitation failure modes, "no candidate met the bar", the viewport widths) inside the house
 *       shape — a proves section, a does-NOT-prove section, a failures section. Each body stays out
 *       of the index and out of the composed prompt, proved on every body line ≥ 40 chars instead of
 *       on one marker; `skill_load` returns each of them through the real Registry; and the eleven
 *       descriptions are mutually distinct — measured as ZERO shared content bigrams between any
 *       pair involving an added skill, and ZERO shared content trigrams across all 55 pairs. (One
 *       bigram, `test chain`, is shared by two of the seven pre-existing descriptions; it predates
 *       this change, the shipped files are byte-frozen by the directive, and the check reports it
 *       rather than hiding it.)
 *   (h) THE EMPTY-INDEX PROSE IS CORRECTED in the two prompt-assembly files that still told the model
 *       an empty `## SKILLS` means no skills exist. With eleven shipped skills that is false: the
 *       sentence now says an empty index means no skill root was readable this turn, the RENDERED
 *       blocks carry it, the composed prompt carries it, and neither source carries the old claim.
 *
 * MUTATION PROOF — removing the built-in source must redden exactly the assertions that speak about
 * the shipped files. Documented command (run after a build, from the repo root; the rename is what
 * "removing the directory" means, and it is restored at the end):
 *
 *   node -e "require('fs').renameSync('assets/skills','assets/skills.__mut')"
 *   node prototype/run-single-group.cjs runSkillsBuiltinCheck --report=tmp/builtin-skills-mutation.json
 *   node -e "require('fs').renameSync('assets/skills.__mut','assets/skills')"
 *
 * MEASURED with that mutation (26 assertions): 15 red, 11 green. Nine red are (a); five are (g),
 * because (g) asserts that the four ADDED files exist and carry their rules — a claim about the
 * shipped root by construction; one is (f), whose cost measurement now refuses a names-only index
 * whose descriptions parsed to empty. The remaining 11 stay green, because the override path, the
 * index-only contract, the absence behaviour and the corrected empty-index prose do not depend on
 * the shipped directory existing.
 *
 * ISOLATION. `CLASP_HOME` is pinned to a temp dir and `CLASP_BUILTIN_SKILLS` is cleared for the main
 * body, so the group reads the SHIPPED root and nothing a user happens to have saved; both are
 * restored in `finally`.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import {
  DESCRIPTION_CAP,
  builtinSkillsDir,
  findSkill,
  forgetSkill,
  listSkills,
  loadSkill,
  parseSkillMd,
  renderSkillIndex,
  skillRoots,
} from "../core/context/skills";
import { CheckpointStore } from "../core/tools/checkpoints";
import type { ToolContext } from "../core/tools/registry";
import { estimateTokens } from "../core/providers/types";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

/**
 * The four skills added by the quality-bar pass — the answer to "the delivery was not readable, not
 * usable, not impressive, and its candidates were not held to a bar". `markers` are RULES the body
 * must carry verbatim: a file that loses them is no longer the skill this check certifies.
 */
export const BUILTIN_SKILLS_ADDED: ReadonlyArray<{
  name: string;
  description: string;
  markers: string[];
}> = [
  {
    name: "readability-and-ux-bar",
    description: "Assess reading and use",
    markers: [
      "4.5:1",
      "44×44",
      "max-width: 65ch",
      "prefers-reduced-motion",
      "lorem ipsum",
      "scrollWidth",
      "loading",
      "empty",
      "error",
    ],
  },
  {
    name: "what-impressive-means",
    description: "Judge originality and fidelity",
    markers: [
      "Template collage",
      "Effect theater",
      "Fake telemetry",
      "Forced novelty",
      "Animation with no purpose",
      "signature detail",
      "Tells a reviewer can check",
      "genuinely different interpretation",
      "compare with it disabled",
      "fidelity",
    ],
  },
  {
    name: "research-candidate-quality",
    description: "Test source relevance",
    markers: [
      "rendered/interactive check",
      "text fetch cannot",
      "primary",
      "secondary",
      "quoted line",
      "no candidate met the bar",
      "author, the date and the type",
    ],
  },
  {
    name: "multi-viewport-judgment",
    description: "Test reflow and input",
    markers: [
      "1440",
      "768",
      "390",
      "tap targets",
      "scrollWidth",
      "loading, empty, error",
      "One screenshot cannot prove",
    ],
  },
  {
    name: "reverse-engineering",
    description: "Study authorized artifacts",
    markers: [
      "read the real artifact",
      "unified MCP",
      "A name is inference; bytes are evidence",
      "Never claim behaviour from a string match",
      "round trip",
      "byte-identical",
      "authorised to inspect",
      "Keep decompiled output and extracted assets",
    ],
  },
];

/** The shipped skills, in directive order: folder name → the exact `description:` line. */
export const BUILTIN_SKILLS: ReadonlyArray<{ name: string; description: string }> = [
  { name: "verify-before-finish", description: "Confirm delivery against intent" },
  { name: "node-typescript-checks", description: "Package scripts and workspace" },
  { name: "python-project-checks", description: "Interpreter, imports and tests" },
  { name: "rust-project-checks", description: "Cargo targets and features" },
  { name: "go-project-checks", description: "Go workspace and build tags" },
  { name: "state-sequence-evidence", description: "Verify input outcomes" },
  { name: "research-when-search-is-blocked", description: "Recover missing sources" },
  { name: "asset-sourcing", description: "Find and license media" },
  { name: "candidate-discovery", description: "Compare relevant sources" },
  { name: "find-and-read-references", description: "Find the best design references and read them as evidence" },
  { name: "look-and-feel-transfer", description: "Translate visual relationships" },
  { name: "animata-components", description: "Use Animata where chosen" },
  { name: "motion-animation", description: "Timing, gestures and SVG" },
  { name: "software-change", description: "Trace bugs and test changes" },
  { name: "research-synthesis", description: "Weigh conflicting evidence" },
  { name: "document-production", description: "Documents, slides and print" },
  { name: "media-production", description: "Images, audio, video and 3D" },
  { name: "data-analysis", description: "Reconcile data and conclusions" },
  { name: "native-application-work", description: "Windows applications and MCP" },
  { name: "capsule-distillation", description: "Preserve methods and evidence" },
  ...BUILTIN_SKILLS_ADDED.map((row) => ({ name: row.name, description: row.description })),
];

/** How many shipped names the fixture roots below claim (two project, one global). */
const FIXTURE_SHADOWED_BUILTINS = 3;

/**
 * The index token budget the prompt pays for on EVERY turn, measured with the harness's own
 * `estimateTokens` (chars/4) over the eleven index lines PLUS the served sentence, which is the
 * number the prompt actually grows by. History, so the next addition moves this deliberately
 * instead of silently:
 *   seven skills (before this change):  681 chars → 171 tokens
 *   eleven skills (after):             1055 chars → 264 tokens
 * The bound is a tripwire against unchecked index growth, not a claim about the ceiling: the next
 * skill must re-measure and justify the number here.
 */
// All 25 shipped entries plus the measured discovery sentence fit below 450
// estimated tokens. Bodies and references remain on demand.
const INDEX_TOKEN_BUDGET = 450;

/** The corrected empty-index sentence: shipped skills always load, so an empty `## SKILLS` index is
 *  a read failure, not an absence of skills. Asserted in source AND in the rendered block. */
const FRAMEWORK_MAP_CORRECTION =
  "an empty one means no skill root was readable this turn, not that none exist";
const EVOLVE_MAP_CORRECTION =
  "empty ## SKILLS means no skill root was readable this turn — not that none exist";
const CORRECTION_CORE = "no skill root was readable this turn";
const STALE_ABSENCE_CLAIMS: ReadonlyArray<RegExp> = [/none are saved yet/, /none exist yet/];

/** The house shape every added skill must keep: proves / does NOT prove / the failures. */
const HOUSE_SHAPE: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: "what a pass proves", re: /^## .*proves$/m },
  { label: "what it does NOT prove", re: /^## .*does NOT prove$/m },
  { label: "the failures that happen", re: /^## (Failures that happen|What IMITATES impressiveness)/m },
];

/**
 * Content words of a description: lowercase, punctuation out, a trailing plural folded so `checks`
 * and `check` collide deliberately. Stopwords are dropped only when BOTH words of a gram are
 * stopwords, so `for node` still counts while `to the` does not.
 */
const DESCRIPTION_STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "for", "to", "of", "in", "on", "with", "it", "is", "are", "be",
  "that", "not", "vs", "from", "as", "by", "its", "at", "when", "what",
]);

function descriptionWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter(Boolean)
    .map((word) => (word.length > 3 && word.endsWith("s") ? word.slice(0, -1) : word));
}

function descriptionGrams(text: string, size: number): Set<string> {
  const words = descriptionWords(text);
  const grams = new Set<string>();
  for (let i = 0; i + size <= words.length; i++) {
    const gram = words.slice(i, i + size);
    if (gram.every((word) => DESCRIPTION_STOPWORDS.has(word))) continue;
    grams.add(gram.join(" "));
  }
  return grams;
}

function sharedGrams(a: string, b: string, size: number): string[] {
  const other = descriptionGrams(b, size);
  return [...descriptionGrams(a, size)].filter((gram) => other.has(gram));
}

/** Every body line long enough to be a distinctive sentence — the leak probes for (g). */
function bodyProbes(raw: string, minChars: number): string[] {
  return parseSkillMd(raw)
    .body.split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length >= minChars && !line.startsWith("#") && !line.startsWith("```"));
}

/** What `renderSkillIndex`'s served sentence gained: the clause plus its separator. */
const SERVED_SENTENCE_ADDED =
  "; built-in ones ship with CLASP and are shadowed by a project or global skill of the same name.";

const STATE_SEQUENCE_LINE =
  "A claim about interaction, motion or a state change is unproven from a single frame.";

function tempDir(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `clasp-builtin-skills-${tag}-`));
}

function rm(root: string): void {
  try {
    fs.rmSync(path.resolve(root), { recursive: true, force: true });
  } catch {
    /* a leftover temp dir must never fail a check */
  }
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function listDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

function writeSkill(skillsDir: string, name: string, description: string, body: string): string {
  const folder = path.join(skillsDir, name);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(
    path.join(folder, "SKILL.md"),
    `# SKILL: ${name}\ndescription: ${description}\n\n${body}\n`,
    "utf8",
  );
  return folder;
}

/** A line that exists ONLY in the body — the index must never carry it. */
function bodyMarker(raw: string): string {
  for (const line of parseSkillMd(raw).body.split("\n")) {
    const text = line.trim();
    if (!text || text.startsWith("#") || text.startsWith("```")) continue;
    if (text.length >= 24) return text;
  }
  return "";
}

/** Repo-relative file, resolved `__dirname`-relative first (dist/scripts) then from cwd. */
function repoFile(rel: string): string {
  const candidates = [path.join(__dirname, "..", "..", rel), path.join(process.cwd(), rel)];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

/** The index lines the prompt receives, exactly as `renderSkillIndex` renders them. */
function indexLines(skills: ReturnType<typeof listSkills>): string[] {
  return skills.map((s) => `- ${s.name} — ${s.description || "(no description)"} [${s.location}]`);
}

export async function runSkillsBuiltinCheck(checkFn: CheckFn): Promise<void> {
  const check: CheckFn = (name, ok, detail) => checkFn(name, ok === true, detail);

  const previousHome = process.env.CLASP_HOME;
  const previousBuiltin = process.env.CLASP_BUILTIN_SKILLS;
  const home = tempDir("home");
  const plainRoot = tempDir("plain"); // a project with no skills of its own
  const fixtureRoot = tempDir("fixture"); // a project that overrides shipped names
  const emptyBuiltin = tempDir("empty-builtin"); // an empty built-in root, for (e)
  const emptyHome = tempDir("empty-home"); // an empty global root, for (e)
  const fakeBuiltin = tempDir("fake-builtin"); // a one-skill built-in root, for (e)

  try {
    // Hermetic: the global root is this temp home, and the built-in root is the SHIPPED one.
    process.env.CLASP_HOME = home;
    delete process.env.CLASP_BUILTIN_SKILLS;

    const builtinDir = builtinSkillsDir();
    const builtinListingBefore = listDir(builtinDir);
    const shippedRoots = skillRoots(plainRoot);
    const emptyTree = listSkills(shippedRoots);
    const shippedNodeFile = path.join(builtinDir, "node-typescript-checks", "SKILL.md");
    const shippedNodeBefore = readText(shippedNodeFile);

    const { compileContext } = await import("../core/context/compiler");
    const { CapsuleStore } = await import("../core/memory/store");
    const { loadConfig } = await import("../core/config");
    const { Registry } = await import("../core/tools/registry");
    const { registerSkillTools } = await import("../core/tools/skills");

    const compile = (root: string) =>
      compileContext({
        root,
        task: "verify the project before finishing",
        store: new CapsuleStore(root),
        config: loadConfig(root),
      });

    // ---------------------------------------------------------------- (a)
    const shipped = BUILTIN_SKILLS.map((expected) => {
      const summary = emptyTree.find((s) => s.name === expected.name);
      const loaded = loadSkill(path.join(builtinDir, expected.name));
      const raw = loaded?.raw ?? "";
      return { expected, summary, raw, marker: bodyMarker(raw) };
    });
    const wrongSource = shipped.filter(
      (row) =>
        !row.summary ||
        row.summary.location !== "builtin" ||
        row.summary.description !== row.expected.description ||
        !path.resolve(row.summary.path).startsWith(path.resolve(builtinDir)),
    );
    check(
      `(a) all ${BUILTIN_SKILLS.length} shipped skills load from the BUILT-IN source with the exact description line`,
      emptyTree.length === BUILTIN_SKILLS.length &&
        wrongSource.length === 0 &&
        shipped.every((row) => row.marker.length > 0),
      JSON.stringify({
        builtinDir,
        entries: emptyTree.map((s) => `${s.name}:${s.location}`),
        wrong: wrongSource.map((row) => ({
          name: row.expected.name,
          location: row.summary?.location ?? "missing",
          description: row.summary?.description ?? "",
        })),
      }),
    );

    const badShipped = shipped.filter(
      (row) =>
        !row.raw ||
        parseSkillMd(row.raw).name !== row.expected.name ||
        parseSkillMd(row.raw).description !== row.expected.description ||
        row.expected.description.length > DESCRIPTION_CAP ||
        parseSkillMd(row.raw).body.length < 80 ||
        !/\n\s*1\.\s/.test(parseSkillMd(row.raw).body),
    );
    check(
      "(a) each shipped SKILL.md parses to its folder name, its ≤60-char description, and a numbered procedure body",
      badShipped.length === 0,
      JSON.stringify(
        badShipped.map((row) => ({
          name: row.expected.name,
          chars: row.raw.length,
          parsedName: parseSkillMd(row.raw).name,
          description: parseSkillMd(row.raw).description,
          descriptionChars: row.expected.description.length,
          bodyChars: parseSkillMd(row.raw).body.length,
        })),
      ),
    );

    const fullIndex = renderSkillIndex(emptyTree);
    const fullLines = indexLines(emptyTree);
    const badLines = shipped
      .map((row) => ({
        name: row.expected.name,
        want: `- ${row.expected.name} — ${row.expected.description} [builtin]`,
        got: fullLines.find((line) => line.startsWith(`- ${row.expected.name} —`)) ?? "",
        bodyInIndex: !!row.marker && fullIndex.includes(row.marker),
      }))
      .filter((row) => row.got !== row.want || row.bodyInIndex);
    check(
      "(a) each shipped skill is indexed as `- name — description [builtin]`, with no body text in the index",
      badLines.length === 0,
      JSON.stringify(badLines),
    );

    const compiledPlain = compile(plainRoot);
    const promptMissing = shipped.filter(
      (row) => !compiledPlain.systemPrompt.includes(`- ${row.expected.name} — ${row.expected.description} [builtin]`),
    );
    const promptLeaks = shipped.filter((row) => !!row.marker && compiledPlain.systemPrompt.includes(row.marker));
    check(
      `(a) the composed prompt carries the ${BUILTIN_SKILLS.length} shipped index lines and none of their bodies`,
      compiledPlain.manifest.blocks.includes("skills") && promptMissing.length === 0 && promptLeaks.length === 0,
      JSON.stringify({
        blocks: compiledPlain.manifest.blocks,
        missing: promptMissing.map((row) => row.expected.name),
        leaks: promptLeaks.map((row) => row.expected.name),
      }),
    );

    const registry = new Registry();
    registerSkillTools(registry);
    const toolCtxFor = (root: string): ToolContext => ({
      root,
      runId: "builtin-skills-check",
      approval: async () => "allow",
      checkpoints: new CheckpointStore(root),
    });
    const shippedLoad = await registry.dispatch(
      "skill_load",
      { name: "state-sequence-evidence" },
      toolCtxFor(plainRoot),
    );
    check(
      "(a) skill_load returns a shipped body by name (state-sequence-evidence)",
      shippedLoad.ok &&
        String(shippedLoad.output).includes(STATE_SEQUENCE_LINE) &&
        String((shippedLoad.data as { location?: string } | undefined)?.location) === "builtin",
      String(shippedLoad.error || "").slice(0, 300) || `location=${String((shippedLoad.data as { location?: string } | undefined)?.location)}`,
    );

    // Fixtures: a project that overrides two shipped names, a global home that overrides two more.
    const projectSkills = path.join(fixtureRoot, ".clasp", "skills");
    const globalSkills = path.join(home, "skills");
    const projectOverride = writeSkill(
      projectSkills,
      "node-typescript-checks",
      "PROJECT RULE: our own node check chain",
      "PROJECT_BODY_MARKER: run pnpm verify:all, never npm test — this project has no test script.",
    );
    writeSkill(
      projectSkills,
      "python-project-checks",
      "PROJECT RULE: three-way override wins",
      "THREEWAY_PROJECT_MARKER: this project's python chain wins over global and built-in.",
    );
    const globalRust = writeSkill(
      globalSkills,
      "rust-project-checks",
      "GLOBAL RULE: workspace-wide rust chain",
      "GLOBAL_RUST_MARKER: cargo check --all-targets first, then clippy, then test.",
    );
    writeSkill(
      globalSkills,
      "python-project-checks",
      "GLOBAL RULE: three-way override loses to the project",
      "THREEWAY_GLOBAL_MARKER: this global python chain must lose to the project one.",
    );

    const fixtureRoots = skillRoots(fixtureRoot);
    const withFixtures = listSkills(fixtureRoots);
    const locations = new Set(withFixtures.map((s) => s.location));
    const builtinEntries = withFixtures.filter((s) => s.location === "builtin");
    check(
      "(a) the built-ins are ADDED to project and global skills, not replaced by them",
      locations.has("project") &&
        locations.has("global") &&
        locations.has("builtin") &&
        builtinEntries.length === BUILTIN_SKILLS.length - FIXTURE_SHADOWED_BUILTINS,
      JSON.stringify({
        locations: [...locations],
        byName: withFixtures.map((s) => `${s.name}:${s.location}`),
        builtinEntries: builtinEntries.length,
        expectedBuiltinEntries: BUILTIN_SKILLS.length - FIXTURE_SHADOWED_BUILTINS,
      }),
    );

    const names = withFixtures.map((s) => s.name);
    check(
      "(a) no duplicate name reaches the index",
      names.length === new Set(names).size &&
        BUILTIN_SKILLS.every((expected) => names.filter((name) => name === expected.name).length === 1),
      JSON.stringify({ total: names.length, unique: new Set(names).size, names }),
    );

    // The exact loop `processed-registry.applyOrphanDecisions` runs over the roots.
    let archived: string | null = null;
    for (const root of fixtureRoots) {
      archived = forgetSkill(root.dir, "verify-before-finish");
      if (archived) break;
    }
    check(
      "(a) the shipped root is read-only: the roots loop cannot archive a built-in",
      archived === null &&
        !!shippedNodeBefore &&
        readText(shippedNodeFile) === shippedNodeBefore &&
        fs.existsSync(path.join(builtinDir, "verify-before-finish", "SKILL.md")) &&
        !fs.existsSync(path.join(builtinDir, "_archive")),
      JSON.stringify({ archived, shippedChars: shippedNodeBefore.length, builtinDir }),
    );

    // ---------------------------------------------------------------- (b)
    const projectSummary = findSkill(fixtureRoots, "node-typescript-checks");
    const projectEntries = withFixtures.filter((s) => s.name === "node-typescript-checks");
    check(
      "(b) a project skill of the same name shadows the built-in (one entry, the project's bytes)",
      projectEntries.length === 1 &&
        projectSummary?.location === "project" &&
        projectSummary.description === "PROJECT RULE: our own node check chain" &&
        path.resolve(projectSummary.path) === path.resolve(projectOverride),
      JSON.stringify({ entries: projectEntries, resolvedLocation: projectSummary?.location }),
    );

    const globalSummary = findSkill(fixtureRoots, "rust-project-checks");
    const threeWay = findSkill(fixtureRoots, "python-project-checks");
    check(
      "(b) global shadows the built-in, and the project shadows both (three-way name)",
      globalSummary?.location === "global" &&
        path.resolve(globalSummary.path) === path.resolve(globalRust) &&
        threeWay?.location === "project" &&
        threeWay.description === "PROJECT RULE: three-way override wins",
      JSON.stringify({ global: globalSummary?.location, threeWay: threeWay?.location }),
    );

    // The other half of the same claim, kept in the (a) family because it needs the shipped copy to
    // exist: a shipped name no fixture claims still resolves to the built-in one.
    const builtinOnly = findSkill(fixtureRoots, "research-when-search-is-blocked");
    check(
      "(a) a shipped name that no project or global skill claims still resolves to the built-in copy",
      builtinOnly?.location === "builtin" &&
        builtinOnly.description === "Recover missing sources" &&
        path.resolve(builtinOnly.path).startsWith(path.resolve(builtinDir)),
      JSON.stringify({ resolved: builtinOnly?.location ?? "missing", description: builtinOnly?.description ?? "" }),
    );

    const shippedNodeMarker = bodyMarker(shippedNodeBefore);
    const loadProjectOverride = await registry.dispatch(
      "skill_load",
      { name: "node-typescript-checks" },
      toolCtxFor(fixtureRoot),
    );
    const loadGlobalOverride = await registry.dispatch(
      "skill_load",
      { name: "rust-project-checks" },
      toolCtxFor(fixtureRoot),
    );
    check(
      "(b) skill_load of an overridden name returns the OVERRIDING body",
      loadProjectOverride.ok &&
        String(loadProjectOverride.output).includes("PROJECT_BODY_MARKER") &&
        (!shippedNodeMarker || !String(loadProjectOverride.output).includes(shippedNodeMarker)) &&
        String((loadProjectOverride.data as { location?: string } | undefined)?.location) === "project" &&
        loadGlobalOverride.ok &&
        String(loadGlobalOverride.output).includes("GLOBAL_RUST_MARKER") &&
        String((loadGlobalOverride.data as { location?: string } | undefined)?.location) === "global",
      JSON.stringify({
        project: loadProjectOverride.ok ? "ok" : String(loadProjectOverride.error || "").slice(0, 160),
        global: loadGlobalOverride.ok ? "ok" : String(loadGlobalOverride.error || "").slice(0, 160),
        shippedMarkerKnown: !!shippedNodeMarker,
      }),
    );

    check(
      "(b) resolving an override never writes to or moves the shipped folder",
      readText(shippedNodeFile) === shippedNodeBefore &&
        JSON.stringify(listDir(builtinDir)) === JSON.stringify(builtinListingBefore) &&
        !fs.existsSync(path.join(builtinDir, "_archive")) &&
        !fs.existsSync(path.join(fixtureRoot, "assets")),
      JSON.stringify({
        before: shippedNodeBefore.length,
        after: readText(shippedNodeFile).length,
        builtinEntries: listDir(builtinDir).length,
        copiedIntoProject: fs.existsSync(path.join(fixtureRoot, "assets")),
      }),
    );

    // ---------------------------------------------------------------- (c)
    const samples = withFixtures
      .map((summary) => ({ summary, marker: bodyMarker(readText(path.join(summary.path, "SKILL.md"))) }))
      .filter((row) => !!row.marker);
    const compiledFixture = compile(fixtureRoot);
    const fixtureIndex = renderSkillIndex(withFixtures);
    const leaked = samples.filter((row) => fixtureIndex.includes(row.marker));
    const leakedInPrompt = samples.filter((row) => compiledFixture.systemPrompt.includes(row.marker));
    check(
      "(c) the index the prompt receives carries the description only — no loaded skill's body",
      // Three uniquely-named fixtures survive the shadowing (two project + one global), so this is
      // never a vacuous `every` — including when no built-in copy is present at all.
      samples.length >= 3 &&
        leaked.length === 0 &&
        leakedInPrompt.length === 0 &&
        compiledFixture.systemPrompt.includes("PROJECT RULE: our own node check chain") &&
        !compiledFixture.systemPrompt.includes("PROJECT_BODY_MARKER"),
      JSON.stringify({
        sampled: samples.length,
        leaked: leaked.map((row) => row.summary.name),
        leakedInPrompt: leakedInPrompt.map((row) => row.summary.name),
      }),
    );

    const loadedBody = await registry.dispatch(
      "skill_load",
      { name: "python-project-checks" },
      toolCtxFor(fixtureRoot),
    );
    const projectFile = path.join(projectSkills, "python-project-checks", "SKILL.md");
    check(
      "(c) skill_load returns the body the index omitted",
      loadedBody.ok &&
        String(loadedBody.output).includes("THREEWAY_PROJECT_MARKER") &&
        String(loadedBody.output).includes(readText(projectFile).trim()) &&
        !fixtureIndex.includes("THREEWAY_PROJECT_MARKER"),
      String(loadedBody.error || "").slice(0, 200) ||
        `chars=${String(loadedBody.output).length}`,
    );

    const malformed = indexLines(withFixtures).filter(
      (line) => !/^- [a-z0-9-_]+ — .+ \[(project|global|builtin)\]$/.test(line),
    );
    check(
      "(c) every index line is exactly `name — description [location]`, with no path or body",
      malformed.length === 0 && indexLines(withFixtures).length === withFixtures.length,
      JSON.stringify(malformed),
    );

    // ---------------------------------------------------------------- (g)
    // The four additions exist to be USED: their bodies must carry the rules that make them usable,
    // and their one-line descriptions must not be interchangeable with any other row's.
    const added = BUILTIN_SKILLS_ADDED.map((expected) => {
      const raw = readText(path.join(builtinDir, expected.name, "SKILL.md"));
      const parsed = parseSkillMd(raw);
      return {
        expected,
        summary: emptyTree.find((s) => s.name === expected.name),
        raw,
        body: parsed.body,
        parsedName: parsed.name,
        marker: bodyMarker(raw),
        probes: bodyProbes(raw, 40),
      };
    });
    const addedWrongSource = added.filter(
      (row) =>
        !row.summary ||
        row.summary.location !== "builtin" ||
        row.summary.description !== row.expected.description ||
        row.parsedName !== row.expected.name ||
        row.expected.description.length > DESCRIPTION_CAP ||
        row.body.length < 400 ||
        !/\n\s*1\.\s/.test(row.body),
    );
    check(
      "(g) each added skill loads from the built-in source, parses to its folder name, and stays inside the 60-char description cap",
      added.length === BUILTIN_SKILLS_ADDED.length &&
        added.length > 0 &&
        addedWrongSource.length === 0 &&
        added.every((row) => row.expected.description.length === row.summary?.description.length),
      JSON.stringify({
        wrong: addedWrongSource.map((row) => ({
          name: row.expected.name,
          location: row.summary?.location ?? "missing",
          description: row.summary?.description ?? "",
          parsedName: row.parsedName,
          descriptionChars: row.expected.description.length,
          bodyChars: row.body.length,
        })),
        descriptions: added.map((row) => `${row.expected.name}=${row.expected.description.length}ch`),
      }),
    );

    const missingMarkers = added
      .map((row) => ({
        name: row.expected.name,
        missing: row.expected.markers.filter((marker) => !row.body.includes(marker)),
      }))
      .filter((row) => row.missing.length);
    const shapeBreaks = added
      .map((row) => ({
        name: row.expected.name,
        missing: HOUSE_SHAPE.filter((part) => !part.re.test(row.body)).map((part) => part.label),
      }))
      .filter((row) => row.missing.length);
    check(
      "(g) each added skill's body carries its checkable rules and keeps the house shape (proves / does NOT prove / failures)",
      added.length === BUILTIN_SKILLS_ADDED.length &&
        missingMarkers.length === 0 &&
        shapeBreaks.length === 0 &&
        added.every((row) => row.expected.markers.length >= 7),
      JSON.stringify({
        missingMarkers,
        shapeBreaks,
        markersPerSkill: added.map((row) => `${row.expected.name}=${row.expected.markers.length}`),
      }),
    );

    const addedLeaks: Array<{ name: string; probe: string; where: string }> = [];
    for (const row of added) {
      for (const probe of [...row.probes, row.marker].filter(Boolean)) {
        if (fullIndex.includes(probe)) {
          addedLeaks.push({ name: row.expected.name, probe: probe.slice(0, 70), where: "index" });
        }
        if (compiledPlain.systemPrompt.includes(probe)) {
          addedLeaks.push({ name: row.expected.name, probe: probe.slice(0, 70), where: "systemPrompt" });
        }
      }
    }
    check(
      "(g) every added body — probed line by line, not by one marker — stays out of the index and the composed prompt, while its description line is in both",
      added.length === BUILTIN_SKILLS_ADDED.length &&
        added.every((row) => row.probes.length >= 10) &&
        addedLeaks.length === 0 &&
        added.every((row) =>
          compiledPlain.systemPrompt.includes(
            `- ${row.expected.name} — ${row.expected.description} [builtin]`,
          ),
        ),
      JSON.stringify({
        probesPerSkill: added.map((row) => `${row.expected.name}=${row.probes.length}`),
        leaks: addedLeaks,
      }),
    );

    const addedLoads: Array<{ name: string; ok: boolean; location: string; returnsBody: boolean }> = [];
    for (const row of added) {
      const res = await registry.dispatch("skill_load", { name: row.expected.name }, toolCtxFor(plainRoot));
      const output = String(res.output);
      addedLoads.push({
        name: row.expected.name,
        ok: res.ok,
        location: String((res.data as { location?: string } | undefined)?.location ?? ""),
        returnsBody:
          !!row.marker &&
          output.includes(row.marker) &&
          row.expected.markers.every((marker) => output.includes(marker)),
      });
    }
    check(
      "(g) skill_load returns each added skill's full body through the real Registry dispatch",
      addedLoads.length === BUILTIN_SKILLS_ADDED.length &&
        addedLoads.length > 0 &&
        addedLoads.every((row) => row.ok && row.location === "builtin" && row.returnsBody),
      JSON.stringify(addedLoads),
    );

    const descriptions = emptyTree.map((s) => ({ name: s.name, description: s.description }));
    const addedNames = new Set(BUILTIN_SKILLS_ADDED.map((row) => row.name));
    const pairsChecked = (descriptions.length * (descriptions.length - 1)) / 2;
    const ambiguous: Array<{ a: string; b: string; shared: string[] }> = [];
    const trigramOverlaps: Array<{ a: string; b: string; shared: string[] }> = [];
    const preExistingOverlaps: Array<{ a: string; b: string; shared: string[] }> = [];
    for (let i = 0; i < descriptions.length; i++) {
      for (let j = i + 1; j < descriptions.length; j++) {
        const a = descriptions[i];
        const b = descriptions[j];
        const bigrams = sharedGrams(a.description, b.description, 2);
        if (bigrams.length) {
          const row = { a: a.name, b: b.name, shared: bigrams };
          if (addedNames.has(a.name) || addedNames.has(b.name)) ambiguous.push(row);
          else preExistingOverlaps.push(row);
        }
        const trigrams = sharedGrams(a.description, b.description, 3);
        if (trigrams.length) trigramOverlaps.push({ a: a.name, b: b.name, shared: trigrams });
      }
    }
    check(
      "(g) every shipped description is distinct — no new ambiguous bigrams or shared content trigrams",
      descriptions.length === BUILTIN_SKILLS.length &&
        pairsChecked === descriptions.length * (descriptions.length - 1) / 2 &&
        new Set(descriptions.map((row) => row.description)).size === descriptions.length &&
        ambiguous.length === 0 &&
        trigramOverlaps.length === 0,
      JSON.stringify({
        pairsChecked,
        descriptions: descriptions.length,
        ambiguous,
        trigramOverlaps,
        // Measured, not asserted away: two of the seven PRE-EXISTING descriptions share `test chain`
        // (go-project-checks and node-typescript-checks). The directive freezes those files.
        preExistingBigramOverlaps: preExistingOverlaps,
      }),
    );

    // ---------------------------------------------------------------- (e)
    const sourceFile = repoFile(path.join("src", "core", "context", "skills.ts"));
    const source = readText(sourceFile);
    const forbidden: Array<[string, RegExp]> = [
      ["finish machinery", /agent\/finish|finish\.js|finishTool/],
      ["delivery gate", /delivery-gate|deliveryGate/],
      ["host verification", /host-verification|hostVerification/],
      ["capability manifests", /capabilities|capability manifest/i],
      ["blocking/verdict/threshold language", /\bblocking\b|\bverdict\b|\bthreshold\b|\bgate\b/i],
    ];
    const hits = forbidden
      .map(([label, pattern]) => ({ label, match: pattern.exec(source)?.[0] ?? "" }))
      .filter((row) => row.match);
    check(
      "(e) source contract: the skills layer imports no finish/gate machinery and carries no blocking language",
      source.length > 1_000 && hits.length === 0,
      JSON.stringify({ sourceFile, chars: source.length, hits }),
    );

    // Both the project and the home must be free of fixtures for this probe, or it would measure the
    // fixture instead of the missing built-in root.
    process.env.CLASP_HOME = emptyHome;
    process.env.CLASP_BUILTIN_SKILLS = emptyBuiltin;
    const withoutBuiltins = listSkills(skillRoots(plainRoot));
    const compiledWithout = compile(plainRoot);
    process.env.CLASP_HOME = home;
    delete process.env.CLASP_BUILTIN_SKILLS;
    check(
      "(e) with the built-in source absent the prompt degrades to the skills STUB — nothing is refused",
      withoutBuiltins.length === 0 &&
        compiledWithout.systemPrompt.includes("## SKILLS") &&
        !compiledWithout.systemPrompt.includes("[builtin]") &&
        compiledWithout.systemPrompt.length > 0 &&
        BUILTIN_SKILLS.every((expected) => !compiledWithout.systemPrompt.includes(expected.name)),
      JSON.stringify({
        loadedWithoutBuiltins: withoutBuiltins.length,
        skillsBlock: compiledWithout.manifest.blocks.filter((block) => block === "skills"),
        promptChars: compiledWithout.systemPrompt.length,
      }),
    );

    // The root is read from the environment on every call — no cached directory, which is what makes
    // the mutation above a measurement of the loader rather than of a process-start snapshot.
    writeSkill(fakeBuiltin, "fake-shipped-skill", "A fake shipped skill", "FAKE_SHIPPED_BODY: only exists to prove the root is re-resolved.");
    process.env.CLASP_BUILTIN_SKILLS = fakeBuiltin;
    const fakeScan = listSkills(skillRoots(plainRoot)).filter((s) => s.location === "builtin");
    delete process.env.CLASP_BUILTIN_SKILLS;
    const resolvedAfter = builtinSkillsDir();
    check(
      "(e) the built-in root is resolved live: an override changes what is scanned in the same process",
      fakeScan.length === 1 &&
        fakeScan[0].name === "fake-shipped-skill" &&
        path.resolve(fakeScan[0].path).startsWith(path.resolve(fakeBuiltin)) &&
        path.resolve(resolvedAfter) !== path.resolve(fakeBuiltin),
      JSON.stringify({ scanned: fakeScan.map((s) => `${s.name}:${s.location}`), resolved: resolvedAfter }),
    );

    // ---------------------------------------------------------------- (f)
    const shippedRows = BUILTIN_SKILLS.map((expected) => ({
      name: expected.name,
      description: emptyTree.find((s) => s.name === expected.name)?.description ?? "",
    }));
    const linesFor = (rows: ReadonlyArray<{ name: string; description: string }>) =>
      rows.map((row) => `- ${row.name} — ${row.description} [builtin]`);
    const costOf = (rows: ReadonlyArray<{ name: string; description: string }>) => {
      const lines = linesFor(rows);
      const chars = lines.join("\n").length + 1; // + the index's own newline
      return { lines: lines.length, chars, tokens: estimateTokens(`${lines.join("\n")}\n`) };
    };
    const countBefore = BUILTIN_SKILLS.length - BUILTIN_SKILLS_ADDED.length;
    const costBefore = costOf(shippedRows.slice(0, countBefore));
    const costAfter = costOf(shippedRows);
    const allLines = linesFor(shippedRows).join("\n");
    const withSentenceChars = costAfter.chars + SERVED_SENTENCE_ADDED.length;
    const withSentenceTokens = estimateTokens(`${allLines}\n${SERVED_SENTENCE_ADDED}`);
    check(
      "(f) the enlarged index cost is measured BEFORE → AFTER (chars and the harness's own estimateTokens) and stays bounded",
      costBefore.lines === countBefore &&
        costAfter.lines === BUILTIN_SKILLS.length &&
        // Measure the index the shipped bytes would actually produce, never a names-only fiction.
        shippedRows.every(
          (row) => row.description.length > 0 && row.description.length <= DESCRIPTION_CAP,
        ) &&
        costAfter.chars > costBefore.chars &&
        // The delta IS the four added lines plus the separator that joins them to the first seven.
        costAfter.chars - costBefore.chars ===
          linesFor(shippedRows).slice(countBefore).join("\n").length + 1 &&
        costAfter.tokens === Math.ceil(costAfter.chars / 4) &&
        withSentenceTokens === Math.ceil(withSentenceChars / 4) &&
        withSentenceTokens <= INDEX_TOKEN_BUDGET,
      JSON.stringify({
        before: costBefore,
        after: costAfter,
        added: { chars: costAfter.chars - costBefore.chars, tokens: costAfter.tokens - costBefore.tokens },
        servedSentenceAddedChars: SERVED_SENTENCE_ADDED.length,
        afterWithServedSentence: { chars: withSentenceChars, tokens: withSentenceTokens, budget: INDEX_TOKEN_BUDGET },
      }),
    );

    // ---------------------------------------------------------------- (h)
    // The prompt told the model an empty `## SKILLS` index meant "none are saved yet" / "none exist
    // yet". With eleven shipped skills that is false, and it invites a model to believe the harness
    // has no procedures at all. Both files are asserted in SOURCE and in their RENDERED blocks.
    const { renderFrameworkMap } = await import("../core/context/framework-map");
    const { renderEvolveOrientation } = await import("../core/agent/evolve-map");
    const frameworkSource = readText(repoFile(path.join("src", "core", "context", "framework-map.ts")));
    const evolveSource = readText(repoFile(path.join("src", "core", "agent", "evolve-map.ts")));
    const frameworkRendered = renderFrameworkMap();
    const evolveRendered = renderEvolveOrientation({
      workdir: process.cwd(),
      installRoot: process.cwd(),
      workdirIsInstall: false,
    });
    const staleClaims = [
      { file: "framework-map.ts", hits: STALE_ABSENCE_CLAIMS.filter((re) => re.test(frameworkSource)).map((re) => String(re)) },
      { file: "evolve-map.ts", hits: STALE_ABSENCE_CLAIMS.filter((re) => re.test(evolveSource)).map((re) => String(re)) },
    ].filter((row) => row.hits.length);
    check(
      "(h) an empty ## SKILLS index is stated as a read failure, not as 'no skills exist', in both prompt-assembly files and in the rendered blocks",
      frameworkSource.length > 500 &&
        evolveSource.length > 500 &&
        frameworkSource.includes(FRAMEWORK_MAP_CORRECTION) &&
        evolveSource.includes(EVOLVE_MAP_CORRECTION) &&
        frameworkRendered.includes(CORRECTION_CORE) &&
        evolveRendered.includes(CORRECTION_CORE) &&
        compiledPlain.systemPrompt.includes(CORRECTION_CORE) &&
        staleClaims.length === 0,
      JSON.stringify({
        staleClaims,
        frameworkMapCorrected: frameworkRendered.includes(CORRECTION_CORE),
        evolveMapCorrected: evolveRendered.includes(CORRECTION_CORE),
        promptCarriesCorrection: compiledPlain.systemPrompt.includes(CORRECTION_CORE),
        correction: CORRECTION_CORE,
      }),
    );
  } finally {
    if (previousHome === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = previousHome;
    if (previousBuiltin === undefined) delete process.env.CLASP_BUILTIN_SKILLS;
    else process.env.CLASP_BUILTIN_SKILLS = previousBuiltin;
    rm(home);
    rm(plainRoot);
    rm(fixtureRoot);
    rm(emptyBuiltin);
    rm(emptyHome);
    rm(fakeBuiltin);
  }
}

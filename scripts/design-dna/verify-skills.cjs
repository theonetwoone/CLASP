/**
 * VERIFY-SKILLS — prove the new capabilities are loadable by CLASP itself, not just present on disk.
 *
 * Uses the app's own compiled skill loader (`dist/core/context/skills.js`) so this checks the real
 * contract: the built-in root is scanned, `# SKILL:`/`description:` parse, the description fits the
 * 60-char index cap, and sibling reference files are discovered for progressive disclosure.
 *
 * Usage: node scripts/design-dna/verify-skills.cjs
 */
const path = require("path");
const fs = require("fs");

const { APP_ROOT: ROOT } = require("./_paths.cjs");
const DIST = path.join(ROOT, "dist", "core", "context", "skills.js");

function main() {
  if (!fs.existsSync(DIST)) {
    console.log(`SKIP: ${path.relative(ROOT, DIST)} not built — run "npm run build" (or "npx tsc") first.`);
    process.exit(0);
  }
  const { skillRoots, listSkills, loadSkill, parseSkillMd, DESCRIPTION_CAP, builtinSkillsDir } = require(DIST);

  console.log(`builtin skills root: ${builtinSkillsDir()}`);
  const roots = skillRoots(ROOT);
  console.log(`roots: ${roots.map((r) => `${r.location}=${path.relative(ROOT, r.dir) || r.dir}`).join(", ")}\n`);

  const expected = ["look-and-feel-transfer", "candidate-discovery", "asset-sourcing"];
  const all = listSkills(roots);
  const byName = new Map(all.map((s) => [s.name, s]));

  let failures = 0;
  for (const name of expected) {
    const found = byName.get(name);
    if (!found) {
      console.log(`FAIL  ${name}: not listed by listSkills()`);
      failures += 1;
      continue;
    }
    const loaded = loadSkill(found.path);
    const parsed = parseSkillMd(fs.readFileSync(found.path + path.sep + "SKILL.md", "utf8"));
    const problems = [];
    if (found.location !== "builtin") problems.push(`location=${found.location} (expected builtin)`);
    if (!parsed.description) problems.push("no description parsed");
    if (!loaded || !loaded.raw || loaded.raw.length < 400) problems.push("SKILL.md body looks empty");
    if (parsed.name !== name) problems.push(`parsed name="${parsed.name}"`);
    if (!loaded || loaded.references.length === 0) problems.push("no sibling reference files discovered");
    if (parsed.description.length > DESCRIPTION_CAP) problems.push("description exceeds the 60-char index cap");
    console.log(
      `${problems.length ? "FAIL " : "ok   "} ${name.padEnd(24)} desc="${parsed.description}" (${parsed.description.length}/${DESCRIPTION_CAP}) refs=[${(loaded ? loaded.references : []).join(", ")}]`,
    );
    for (const p of problems) console.log(`        - ${p}`);
    failures += problems.length ? 1 : 0;
  }

  // Every skill CLASP will serve, from every root.
  //
  // This used to filter to `expected ∪ builtin`, which silently hid any working skill installed at
  // the GLOBAL root — so a skill that loaded fine (project > global > builtin precedence) did not
  // appear in the report at all, and the count read as if it were the whole index.
  const index = all;
  console.log(
    `\n## SKILLS index lines that CLASP will serve (${index.length} total; roots in precedence order: ` +
      `${roots.map((r) => r.location).join(" > ")}):`,
  );
  for (const s of index) console.log(`- ${s.name} — ${s.description || "(no description)"} [${s.location}]`);

  console.log(`\n${failures ? `${failures} skill(s) FAILED verification` : "all new skills verified against CLASP's loader"}`);
  process.exit(failures ? 1 : 0);
}

main();
